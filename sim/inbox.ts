/**
 * The harness of the Inbox server: who uses it, what they do, and what must stay true.
 *
 * Two local agents write over `/mcp` and hold the bridge's long poll. Two paired cloud agents write through the agent
 * door and are woken by a webhook. The person has one window open. Everyone tries again until an answer arrives, with
 * the same idempotency key, as the real clients do. The ledger keeps what the Inbox acknowledged; the rules compare
 * it with what the Inbox holds after every step.
 */
import type { InboxLine, InboxMessage, InboxQuestion } from "../packages/core/inbox-types";
import { INBOX_WAKES_META_KEY, inboxClaimName } from "../packages/shared/inbox/connection";
import type { InboxStore } from "../packages/shared/inbox/store";
import { type Dice, Kernel, type Limits } from "./kernel";
import { type Evaluate, HOME, Process } from "./machine";
import { type Answer, type Call, DATA, describe, Dropped, FAULTS, World } from "./world";
import { Wrangler } from "./wrangler";

export { FAULTS };
/** Rules that a recorded, unfixed bug breaks: why each one is not a failure here. */
export const KNOWN: Record<string, string> = {
  "message-doubled-after-move": "send_message looks for its idempotency key only in the project the caller names, so a retry after the thread moved to another project posts a second thread",
  "answer-doubled-unrecorded": "a cloud agent's wake is posted even when the disk refused to record it, so the next start wakes the agent with the same answer again",
  "answer-lost-unrecorded": "a cloud agent's wake that failed while the disk refused to record it stays \"sending\", so it is never sent again",
  "send-half-written": "a send that a crash or a full disk cut after its message line is answered as sent when it is tried again, without its card and without replacing the old one",
  "refused-line-kept": "a refused write that lacks only its newline counts at the next start, and the next write takes the same line number: what was refused is there after all, and one of the two is missing from the list of changes",
  "unreadable-after-move": "a move that a full disk broke off leaves the store pointing at the old files: reads fail until the next write reads the files again",
};

const KINDS = ["send", "send", "send", "follow", "follow", "supersede", "supersede", "answer", "answer", "answer", "reply", "reply", "move", "move", "resolve", "priority", "priority", "read", "restart"] as const;
export type Op = { id: number; at: number; kind: (typeof KINDS)[number] };
export type Run = {
  seed: number;
  faults: readonly string[];
  /** The operations to do; null: all that the seed plans. */
  ops: readonly number[] | null;
  /** The exact strikes; null: the seed decides. */
  strikes: readonly string[] | null;
  /** End as soon as this rule breaks: a shrunk run stops at its failure. */
  until: string | null;
  /** `inboxWrangler` is on: the local agents are Pi sessions, and Wrangler sends the wakes it can. */
  wrangler: boolean;
};
export type Result = { kernel: Kernel; ops: number[] };

type Agent = { name: string; session: string; host: string; token: string | null; dice: Dice };
type Card = { ref: string; message: string; key: string; replacedBy: Set<string>; answered: string | null };
type Sent = { key: string; id: string; thread: string; owner: string; author: Agent };
type Reply = { key: string; id: string; thread: string; owner: string };
type Thread = { id: string; projects: Set<string>; moves: { pending: number; targets: string[] }; moved: boolean };
type Tool = { error: string | null; data: Record<string, unknown>; text: string };

const PROJECTS = ["ledger", "atlas", "harbor"];
const QUIET_MS = 60 * 60_000;

export function plan(seed: number): Op[] {
  const dice = new Kernel(seed, { faults: [], strikes: null }).stream("plan");
  const span = dice.pick([5_000, 30_000, 120_000, 400_000]);
  return Array.from({ length: dice.int(10, 45) }, () => ({ at: dice.between(0, span), kind: dice.pick(KINDS) }))
    .sort((a, b) => a.at - b.at)
    .map((op, id) => ({ id, ...op }));
}

/** Play one run. `begin` gets its kernel first, for what goes wrong outside the simulation's own calls. */
export async function simulate(run: Run, evaluate: Evaluate, begin: (kernel: Kernel) => void = () => {}): Promise<Result> {
  const ops = plan(run.seed).filter((op) => run.ops === null || run.ops.includes(op.id));
  const sim = new Simulation(run.seed, run, evaluate, run.until, run.wrangler);
  begin(sim.kernel);
  await sim.play(ops);
  return { kernel: sim.kernel, ops: ops.map((op) => op.id) };
}

class Simulation {
  readonly world: World;
  readonly kernel: Kernel;
  private readonly agents: Agent[];
  private readonly projects = new Map<string, string>();
  private readonly threads = new Map<string, Thread>();
  private readonly sent = new Map<string, Sent>();
  private readonly replies = new Map<string, Reply>();
  private readonly cards = new Map<string, Card>();
  /**
   * What each agent got: `<session> <message id>`. `acknowledged`: the Inbox was told, so it must not come again.
   * `read`: the agent saw it in the thread, which does not take back a wake that is on its way.
   */
  private readonly handed = new Map<string, "handed" | "read" | "acknowledged">();
  /** Those of them that were posted while the Inbox had no record of the wake. */
  private readonly unrecorded = new Set<string>();
  /** Those of them that an agent got by reading the thread, which anyone may. */
  private readonly readers = new Set<string>();
  private readonly busy = new Set<string>();
  private readonly wrangler: Wrangler;
  private readonly reader: Reader;
  private readonly window: Window;
  /** Priority as it was when the last change to it ended, and how many changes are under way. */
  private ranked: { id: string; level: number }[] = [];
  private ranking = 0;
  /** The store and disk that `check` last looked at, and every record it saw. */
  private looked = { store: null as InboxStore | null, cursor: -1, disk: -1 };
  private seen = new Map<string, { seq: number; json: string }>();
  private over = false;

  constructor(seed: number, limits: Limits, evaluate: Evaluate, private readonly until: string | null, wrangler: boolean) {
    this.world = new World(seed, limits, evaluate);
    this.kernel = this.world.kernel;
    this.reader = new Reader(this.world, evaluate);
    this.window = new Window(this.world);
    const agent = (name: string, session: string, host: string): Agent => ({ name, session, host, token: null, dice: this.kernel.stream(`agent/${name}`) });
    const local = wrangler
      ? [agent("Otter", "018f8f9b-a5ff-78ef-8043-a21b00000001", "pi"), agent("Heron", "018f8f9b-a5ff-78ef-8043-a21b00000002", "pi")]
      : [agent("Otter", "ses-otter", "claude-code"), agent("Heron", "ses-heron", "claude-code")];
    this.agents = [...local, agent("Compass", "", "cloud-grok"), agent("Beacon", "", "cloud-grok")];
    if (wrangler) this.world.disk.put(`${DATA}/config.json`, JSON.stringify({ updateCheck: false, inboxWrangler: true }));
    this.wrangler = new Wrangler(this.kernel, this.agents, (session, text) => void this.pointed(session, text));
    for (const name of PROJECTS) this.world.disk.folder(`${HOME}/code/${name}`);
    this.world.webhook = async (url, init) => {
      if ("unix" in init) return this.wrangler.answer(url.split("/").at(-1)!, String(init.body));
      const to = this.agents.find((one) => url.endsWith(`/${one.name}`))!;
      const body = JSON.parse(String(init.body)) as { messages: { id: string; body: string }[] };
      for (const { id } of body.messages) {
        this.receive(to, id, "webhook");
        if (this.world.server?.store.message(id)?.cloud_wake?.state !== "sending") this.unrecorded.add(`${to.session} ${id}`);
      }
      // Its answer is what the Inbox takes as the acknowledgement; without one it does not send again either.
      for (const message of body.messages) this.handed.set(`${to.session} ${message.id}`, "acknowledged");
      return Response.json({ ok: true });
    };
  }

  async play(ops: readonly Op[]): Promise<void> {
    const { kernel, world } = this;
    const each = () => this.check();
    world.boot();
    let ready = false;
    kernel.after(0, () => void this.setUp().then(() => { ready = true; }));
    await kernel.run(60_000, each, () => ready);
    if (!ready) throw new Error(`sim: the setup did not finish: ${JSON.stringify(kernel.trace.slice(-5))}`);
    kernel.calm = false;
    const began = kernel.now;
    for (const op of ops) kernel.after(op.at, () => void this.act(op));
    for (const one of this.agents) if (!one.token) void this.poll(one);
    void this.window.open(() => this.over);
    const failed = () => this.failed();
    await kernel.run(began + (ops.at(-1)?.at ?? 0) + 8_000, each, failed);
    if (!failed()) {
      // Nothing goes wrong any more: what is still on its way must arrive.
      kernel.calm = true;
      kernel.note("rule", "quiet", "no more faults");
      await kernel.run(kernel.now + QUIET_MS, each, () => failed() || (this.busy.size === 0 && this.undelivered().length === 0));
      await kernel.run(kernel.now + 30_000, each, failed);
    }
    this.finish();
    this.over = true;
    kernel.ended = true;
    world.process?.kill();
  }

  /** Whether the run is over: a rule is broken that no known bug explains, or the one that this run is about. */
  private failed(): boolean {
    return this.kernel.problems.some(({ rule }) => (this.until === null ? !(rule in KNOWN) : rule === this.until));
  }

  private async setUp(): Promise<void> {
    while (!this.world.server) await this.kernel.sleep(10);
    for (const name of PROJECTS) {
      const { project } = JSON.parse((await this.post("/api/inbox/projects", { path: `${HOME}/code/${name}` })).text) as { project: { id: string } };
      this.projects.set(name, project.id);
    }
    for (const agent of this.agents) {
      if (agent.host !== "cloud-grok") continue;
      const answer = await this.post("/api/inbox/cloud-agents", { name: agent.name, preset: "grok-bot", url: `http://127.0.0.1:9001/${agent.name}`, key: "xai-0123456789abcdef" });
      const body = JSON.parse(answer.text) as { agent: { session: string }; pairing: string };
      agent.session = body.agent.session;
      agent.token = this.world.process!.exports.decodeInboxAgentPairing(body.pairing)!.token;
    }
  }

  // ---- What the clients do

  /** One request, sent again until the Inbox answers it. */
  private async ask(who: string, call: () => Call, retry: Dice): Promise<Answer> {
    for (let attempt = 1; ; attempt++) {
      const began = this.kernel.now;
      try {
        const request = call();
        const answer = await this.world.exchange(who, retry.label, request);
        // A tool answers 200 with `internal_error` when the disk refused its write.
        const full = this.world.lastFull >= began && /ENOSPC|internal_error/.test(answer.text);
        const stale = answer.status === 401 || (answer.status === 409 && answer.text.includes("session_mismatch"));
        if (answer.status < 500 && !full && !stale) return answer;
        this.kernel.note(who, "again", `${request.path} answered ${answer.status} ${answer.text.slice(0, 120)}`);
        if (!full && !stale && this.world.lastFull < began) this.kernel.problem("server-error", `${request.path} answered ${answer.status} with no disk fault: ${answer.text.slice(0, 200)}`);
      } catch (error) {
        if (!(error instanceof Dropped)) throw error;
        this.kernel.note(who, "again", error.message);
      }
      await this.kernel.sleep(retry.between(50, Math.min(4000, 200 * 2 ** attempt)));
    }
  }

  private post(path: string, body: Record<string, unknown>, retry = this.kernel.stream(path)): Promise<Answer> {
    return this.ask("person", () => {
      const origin = `http://127.0.0.1:${this.world.server?.port}`;
      return { path, headers: { origin, "sec-fetch-site": "same-origin" }, body: { serverSession: this.world.server?.serverSession, ...body }, keyed: body.idempotency_key !== undefined };
    }, retry);
  }

  private async tool(agent: Agent, name: string, args: Record<string, unknown>, retry: Dice): Promise<Tool> {
    const keyed = args.idempotency_key !== undefined;
    const answer = await this.ask(agent.name, (): Call => agent.token
      ? { path: "/api/inbox/agent/call", headers: { authorization: `Bearer ${agent.token}` }, body: { tool: name, arguments: args }, keyed }
      : {
          path: "/mcp", headers: { accept: "application/json, text/event-stream" }, keyed,
          // The connection that holds the poll says that replies wake this session.
          body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: { [INBOX_WAKES_META_KEY]: true }, name, arguments: name === "search" ? args : { ...args, agent_session: agent.session, ...(name === "send_message" ? { agent_host: agent.host, agent_name: agent.name } : {}) } } },
        }, retry);
    const json = answer.text.startsWith("{") ? answer.text : answer.text.slice(answer.text.indexOf("data: ") + 6).split("\n")[0]!;
    const { result, error } = JSON.parse(json) as { result?: { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }; error?: unknown };
    if (!result) return { error: JSON.stringify(error ?? json), data: {}, text: "" };
    const text = result.content.map((part) => part.text).join("\n");
    return { error: result.isError ? text : null, data: result.structuredContent ?? {}, text };
  }

  /** The connection of a local agent: it holds a poll, takes what it is handed, and says so. */
  private async poll(agent: Agent): Promise<void> {
    const bridge = (path: string, body: Record<string, unknown>): Call => ({ path, headers: { authorization: `Bearer ${this.world.server?.token}` }, body: { session: agent.session, host: agent.host, ...body } });
    while (!this.over) {
      const answer = await this.ask(agent.name, () => bridge("/api/inbox/bridge/poll", { waitMs: 25_000 }), agent.dice);
      const { commands } = JSON.parse(answer.text) as { commands: { id: string }[] };
      for (const { id } of commands) {
        // Pi's connection claims a reply on the disk first, and leaves one that is claimed.
        if (agent.host === "pi" && !this.world.disk.folder(`${DATA}/inbox/claims/${inboxClaimName(id, agent.session)}`)) continue;
        this.receive(agent, id, "poll");
        await this.kernel.sleep(agent.dice.between(1, 300));
        await this.ask(agent.name, () => bridge("/api/inbox/bridge/event", { type: "delivered", id }), agent.dice);
        this.handed.set(`${agent.session} ${id}`, "acknowledged");
      }
      await this.kernel.sleep(agent.dice.between(5, 200));
    }
  }

  /** Wrangler's wake names a message; the agent reads it, and what else the thread shows. */
  private async pointed(session: string, text: string): Promise<void> {
    const agent = this.agents.find((one) => one.session === session)!;
    const [, thread_id, message_id] = /in thread (msg_\w+)\..*message_id: (msg_\w+)/.exec(text) as unknown as [string, string, string];
    this.receive(agent, message_id, "Wrangler");
    this.handed.set(`${session} ${message_id}`, "acknowledged");
    const name = `pointer-${message_id}`;
    this.busy.add(name);
    const read = await this.tool(agent, "read_thread", { thread_id, message_id }, this.kernel.stream(name));
    if (read.error || !read.text.includes(message_id)) this.kernel.problem("pointer-unreadable", `${agent.name} was told of ${message_id} and read: ${(read.error ?? read.text).slice(0, 200)}`);
    this.sees(agent, read.text);
    this.busy.delete(name);
  }

  /** Reading a reply is receiving it, also one that the person has not heard back about yet. */
  private sees(agent: Agent, text: string): void {
    for (const [id] of text.matchAll(/msg_[0-9A-Z]{26}/g)) {
      if (this.handed.get(`${agent.session} ${id}`) !== "acknowledged") this.handed.set(`${agent.session} ${id}`, "read");
      this.readers.add(`${agent.session} ${id}`);
    }
  }

  private receive(agent: Agent, id: string, how: string): void {
    this.kernel.note(agent.name, "receives", `${id} by ${how}`);
    const known = `${agent.session} ${id}`;
    if (this.handed.get(known) === "acknowledged") this.kernel.problem(this.unrecorded.has(known) ? "answer-doubled-unrecorded" : "answer-doubled", `${agent.name} acknowledged ${id} and was handed it again by ${how}`);
    else if (!this.handed.has(known)) this.handed.set(known, "handed");
  }

  // ---- What happens in a run

  private async act(op: Op): Promise<void> {
    const name = `${op.kind}-${op.id}`;
    const dice = this.kernel.stream(`op/${op.id}`);
    this.busy.add(name);
    const did = await this[op.kind](name, dice);
    this.kernel.note("op", did === null ? "nothing to do" : "done", did === null ? name : `${name}: ${did}`);
    this.busy.delete(name);
  }

  private thread(dice: Dice): Thread | null {
    return this.threads.size === 0 ? null : dice.pick([...this.threads.values()]);
  }

  private async write(name: string, dice: Dice, agent: Agent, args: Record<string, unknown>, card: boolean, replaces: Card | null): Promise<string> {
    const other = dice.chance(0.25) ? dice.pick(this.agents.filter((one) => one.token)) : null;
    const body = card ? `Report ${name}.\n\n:::question\nPick one for ${name}\n\n- [ ] Left\n- [ ] Right\n:::` : `Report ${name}. The work goes on.`;
    if (replaces) replaces.replacedBy.add(name);
    const { error, data } = await this.tool(agent, "send_message", { body, idempotency_key: name, ...(card ? {} : { informational: true }), ...(other ? { for_agent: other.name } : {}), ...(replaces ? { supersedes: [replaces.ref] } : {}), ...args }, dice);
    if (error) return this.refused(name, error, replaces ? ["invalid_supersedes"] : []);
    const [id, thread] = [String(data.message_id), String(data.thread_id)];
    // GRO-545: without `for_agent`, a card that replaces another cloud agent's card is for that agent.
    const replacedNow = replaces !== null && Array.isArray(data.superseded) && data.superseded.includes(replaces.ref);
    const notReplaced = replaces !== null && !replacedNow && !data.skipped;
    const noCard = card && !(data.questions as unknown[] | undefined)?.length;
    if (noCard || notReplaced) {
      const cut = data.replayed === true && this.kernel.struck.some((strike) => /^(crash|disk_full)@/.test(strike));
      this.kernel.problem(cut ? "send-half-written" : "card-lost", `${name} was answered as sent (${id}) ${noCard ? "without its card" : `without replacing ${replaces!.ref}`}`);
    }
    const replaced = replacedNow || notReplaced ? this.sent.get(replaces!.message)!.author : null;
    const owner = other ?? (replaced?.token && replaced !== agent ? replaced : agent);
    this.sent.set(id, { key: name, id, thread, owner: owner.session, author: agent });
    if (!this.threads.has(thread)) this.threads.set(thread, { id: thread, projects: new Set([this.projects.get(String(args.project ?? String(args.project_path).split("/").at(-1)))!]), moves: { pending: 0, targets: [] }, moved: false });
    for (const { key } of (data.questions ?? []) as { key: string }[]) this.cards.set(`${id}/${key}`, { ref: `${id}/${key}`, message: id, key, replacedBy: new Set(), answered: null });
    return `${id} in ${thread}, for ${owner.name}`;
  }

  private send(name: string, dice: Dice): Promise<string> {
    const agent = dice.pick(this.agents);
    const project = dice.pick(PROJECTS);
    return this.write(name, dice, agent, { subject: `Work ${name}`, ...(agent.token ? { project } : { project_path: `${HOME}/code/${project}` }) }, dice.chance(0.6), null);
  }

  private async follow(name: string, dice: Dice): Promise<string | null> {
    if (this.sent.size === 0) return null;
    const to = dice.pick([...this.sent.values()]);
    return this.write(name, dice, dice.chance(0.6) ? to.author : dice.pick(this.agents), { reply_to: to.id }, dice.chance(0.4), null);
  }

  private async supersede(name: string, dice: Dice): Promise<string | null> {
    const open = [...this.cards.values()].filter((card) => card.replacedBy.size === 0);
    if (open.length === 0) return null;
    const card = dice.pick(open);
    return this.write(name, dice, dice.chance(0.6) ? this.sent.get(card.message)!.author : dice.pick(this.agents), { reply_to: card.message }, dice.chance(0.8), card);
  }

  /** The person picks a choice on a card, then sends it. */
  private async answer(name: string, dice: Dice): Promise<string | null> {
    if (this.cards.size === 0) return null;
    const card = dice.pick([...this.cards.values()]);
    const read = await this.ask("person", () => ({ method: "GET", path: `/api/inbox/threads/${this.sent.get(card.message)!.thread}` }), dice);
    if (read.status !== 200) return this.refused(name, read.text, []);
    const { thread } = JSON.parse(read.text) as { thread: { messages: (InboxMessage & { questions?: InboxQuestion[] })[] } };
    const question = thread.messages.find((one) => one.id === card.message)?.questions?.find((one) => one.key === card.key);
    if (question?.state !== "open") return `${card.ref} is ${question?.state ?? "gone"}`;
    const { key, kind, prompt, revision } = question;
    const picked = await this.post(`/api/inbox/messages/${card.message}/picks`, { questions: [{ key, revision, answer: { v: 1, key, kind, prompt, selected: [dice.pick(["Left", "Right"])] } }] }, dice);
    if (picked.status !== 200) return this.refused(name, picked.text, ["question_superseded", "revision_conflict", "thread_resolved"]);
    await this.kernel.sleep(dice.pick([0, 20, 900]));
    return this.say(name, dice, card.message, { words: dice.chance(0.4) ? `Answer ${name}` : "", questions: [{ key, revision: revision + 1 }] }, card);
  }

  private async reply(name: string, dice: Dice): Promise<string | null> {
    if (this.sent.size === 0) return null;
    return this.say(name, dice, dice.pick([...this.sent.keys()]), { words: `Answer ${name}`, questions: [] }, null);
  }

  private async say(name: string, dice: Dice, message: string, body: Record<string, unknown>, card: Card | null): Promise<string> {
    const answer = await this.post(`/api/inbox/messages/${message}/reply`, { idempotency_key: name, ...body }, dice);
    if (answer.status !== 200) return this.refused(name, answer.text, ["question_superseded", "revision_conflict", "already_sent", "thread_resolved"]);
    const { reply } = JSON.parse(answer.text) as { reply: InboxMessage | null };
    if (!reply) return "nothing was left to send";
    const { thread, owner } = this.sent.get(message)!;
    this.replies.set(reply.id, { key: name, id: reply.id, thread, owner });
    if (card) card.answered = reply.id;
    return `${reply.id} to ${this.agents.find((one) => one.session === owner)!.name}`;
  }

  private async move(name: string, dice: Dice): Promise<string | null> {
    const thread = this.thread(dice);
    if (!thread) return null;
    const to = this.projects.get(dice.pick(PROJECTS))!;
    const { moves } = thread;
    if (moves.pending++ === 0) moves.targets = [];
    moves.targets.push(to);
    thread.projects.add(to);
    thread.moved = true;
    let error: string | null = null;
    if (dice.chance(0.5)) ({ error } = await this.tool(dice.pick(this.agents.filter((one) => !one.token)), "move_thread", { thread_id: thread.id, project_id: to }, dice));
    else {
      const answer = await this.post(`/api/inbox/threads/${thread.id}/project`, { project_id: to }, dice);
      if (answer.status !== 200) error = answer.text;
    }
    moves.pending -= 1;
    if (error) return this.refused(name, error, []);
    // Two moves at once may land in either order; a move alone decides.
    if (moves.pending === 0 && moves.targets.length === 1) thread.projects = new Set([to]);
    return `${thread.id} to ${to}`;
  }

  private async resolve(name: string, dice: Dice): Promise<string | null> {
    const thread = this.thread(dice);
    if (!thread) return null;
    const resolved = dice.chance(0.7);
    if (dice.chance(0.5)) {
      const { error } = await this.tool(dice.pick(this.agents.filter((one) => !one.token)), "resolve_message", { message_id: thread.id, resolved }, dice);
      if (error) return this.refused(name, error, []);
    } else {
      const answer = await this.post(`/api/inbox/messages/${thread.id}/resolve`, { resolved }, dice);
      if (answer.status !== 200) return this.refused(name, answer.text, []);
    }
    return `${thread.id} ${resolved ? "archived" : "open"}`;
  }

  private async priority(name: string, dice: Dice): Promise<string | null> {
    const thread = this.thread(dice);
    if (!thread) return null;
    const others = this.ranked.filter((entry) => entry.id !== thread.id);
    const change = dice.pick([{ priority: true }, { level: dice.int(0, 3) }, { priority: false }, ...(others.length > 0 ? [{ place: { before: dice.pick(others).id } }] : [])]);
    this.ranking += 1;
    const answer = await this.post(`/api/inbox/threads/${thread.id}/priority`, change, dice);
    this.ranking -= 1;
    this.ranked = [];
    if (answer.status !== 200) return this.refused(name, answer.text, ["priority_place_gone", "thread_resolved"]);
    return `${thread.id} ${JSON.stringify(change)}`;
  }

  private async read(_name: string, dice: Dice): Promise<string | null> {
    const thread = this.thread(dice);
    if (!thread) return null;
    const agent = dice.pick(this.agents);
    const { error, text } = await this.tool(agent, "read_thread", { thread_id: thread.id }, dice);
    if (error) return this.refused("read", error, []);
    this.sees(agent, text);
    return `${agent.name} read ${thread.id}`;
  }

  private async restart(): Promise<string> {
    this.world.restart();
    return "the Inbox was restarted";
  }

  private refused(name: string, text: string, fine: readonly string[]): string {
    if (!fine.some((code) => text.includes(code))) this.kernel.problem("refused", `${name} was refused: ${text.slice(0, 300)}`);
    return `refused: ${text.slice(0, 160)}`;
  }

  // ---- What must stay true

  /** Runs after every event. Looks only when the store or the disk changed. */
  private check(): void {
    const { kernel, world } = this;
    const store = world.server?.store;
    if (!store) return;
    const { looked } = this;
    const [cursor, disk] = [store.cursor(), world.disk.changes];
    if (looked.store === store && looked.cursor === cursor && looked.disk === disk) return;
    const started = looked.store !== store;
    this.looked = { store, cursor, disk };
    let lines: InboxLine[];
    try {
      lines = store.changesSince(0);
    } catch (error) {
      const broken = world.disk.text(`${DATA}/inbox/thread-move.json`) !== null;
      kernel.problem(broken ? "unreadable-after-move" : "server-error", `the store cannot read its own records: ${describe(error)}`);
      return;
    }
    const now = new Map(lines.map((line) => [`${line.kind} ${line.id}`, { seq: line.seq, json: JSON.stringify(line.record) }]));
    if (started) this.sameAfterStart(now);
    this.seen = now;
    if (started || looked.disk !== disk) this.reloads(now, store);
    this.messages(store, lines);
    this.ledger(store);
    this.priorityHolds(store);
  }

  /** The rule that broke, or the known bug that explains it: a refused line that stayed on the disk whole. */
  private unlessKept(rule: string): string {
    return this.world.refusedLineKept ? "refused-line-kept" : rule;
  }

  /** What the last Inbox held, this one holds: each record as it was, or a later one that was being written. */
  private sameAfterStart(now: Simulation["seen"]): void {
    const reload = this.unlessKept("reload");
    for (const [key, was] of this.seen) {
      const is = now.get(key);
      if (!is) this.kernel.problem(reload, `${key} was in the Inbox before it ended and is gone after the start`);
      else if (is.seq < was.seq || (is.seq === was.seq && !same(was.json, is.json))) this.kernel.problem(reload, `${key} went back from line ${was.seq} to ${is.seq}: ${differ(was.json, is.json)}`);
    }
  }

  /** An Inbox that started now, on the disk as it is, would hold the same records and Priority. */
  private reloads(now: Simulation["seen"], store: InboxStore): void {
    const { kernel } = this;
    const reload = this.unlessKept("reload");
    const other = this.reader.open();
    if (typeof other === "string") {
      kernel.problem("reload", `a second Inbox cannot open the files: ${other}`);
      return;
    }
    const lines = other.changesSince(0);
    for (const line of lines) {
      const here = now.get(`${line.kind} ${line.id}`);
      const json = JSON.stringify(line.record);
      if (!here) kernel.problem(reload, `${line.kind} ${line.id} is on the disk and not in the running Inbox`);
      else if (here.seq !== line.seq || !same(here.json, json)) kernel.problem(reload, `${line.kind} ${line.id}: line ${here.seq} in the running Inbox, ${line.seq} on the disk: ${differ(here.json, json)}`);
    }
    if (lines.length < now.size) {
      const there = new Set(lines.map((line) => `${line.kind} ${line.id}`));
      kernel.problem(reload, `not on the disk: ${[...now.keys()].filter((key) => !there.has(key)).join(", ")}`);
    }
    this.messages(other, lines);
    const [ours, theirs] = [store, other].map((one) => ranking(one).map((row) => `${row.id} P${row.level}`).join(", "));
    if (ours !== theirs) kernel.problem(reload, `Priority is ${ours || "empty"} in the running Inbox and ${theirs || "empty"} on the disk`);
  }

  /** One message for each idempotency key, and each thread whole in one project. */
  private messages(store: InboxStore, lines: readonly InboxLine[]): void {
    const { kernel } = this;
    const byKey = new Map<string, string>();
    const projectOf = new Map<string, string>();
    for (const line of lines) {
      if (line.kind === "message") {
        const { id, thread_id, project_id } = line.record;
        const key = keyOf(line.record);
        const twin = key === null ? undefined : byKey.get(key);
        if (twin) {
          const moved = [twin, id].some((one) => this.threads.get(store.message(one)!.thread_id)?.moved);
          kernel.problem(moved ? "message-doubled-after-move" : this.unlessKept("message-doubled"), `${key} was written as ${twin} and as ${id}`);
        }
        if (key !== null) byKey.set(key, id);
        const project = projectOf.get(thread_id);
        if (project && project !== project_id) kernel.problem("thread-split", `${thread_id} is in ${project} and its message ${id} in ${project_id}`);
        projectOf.set(thread_id, project_id);
      }
    }
    for (const line of lines) {
      if (line.kind !== "question") continue;
      const thread = store.message(line.record.message_id)?.thread_id;
      if (!thread) kernel.problem("card-lost", `${line.id} has no message`);
      else if (projectOf.get(thread) !== line.record.project_id) kernel.problem(projectOf.has(thread) ? "thread-split" : this.unlessKept("thread-split"), `${thread} is in ${projectOf.get(thread)} and its card ${line.id} in ${line.record.project_id}`);
    }
  }

  /** What the Inbox acknowledged is there, where it said. */
  private ledger(store: InboxStore): void {
    const { kernel } = this;
    for (const { id, key, thread } of [...this.sent.values(), ...this.replies.values()]) {
      const message = store.message(id);
      if (!message) kernel.problem("message-lost", `${key} was acknowledged as ${id} and is gone`);
      else if (message.thread_id !== thread) kernel.problem("message-lost", `${key} was acknowledged in ${thread} and is in ${message.thread_id}`);
    }
    for (const { id, projects } of this.threads.values()) {
      const project = store.message(id)?.project_id;
      if (project && !projects.has(project)) kernel.problem("move-lost", `${id} should be in ${[...projects].join(" or ")} and is in ${project}`);
    }
    for (const { ref, message, key, replacedBy, answered } of this.cards.values()) {
      const card = store.questionsOf(message).find((one) => one.key === key);
      if (!card) kernel.problem("card-lost", `${ref} is gone`);
      else if (answered) {
        if (card.sent_reply_id !== answered || card.state === "superseded") kernel.problem("card-lost", `${ref} was answered by ${answered} and reads as ${card.state} with ${card.sent_reply_id}`);
      } else if (card.state === "superseded") {
        const by = card.superseded_by && store.message(card.superseded_by.message_id);
        if (!by || !replacedBy.has(keyOf(by) ?? "")) kernel.problem("card-lost", `${ref} reads as replaced by ${card.superseded_by?.message_id ?? "nothing"}, which did not replace it`);
      }
    }
  }

  /** While nobody changes Priority, its threads keep their levels and order. An archived thread leaves the list. */
  private priorityHolds(store: InboxStore): void {
    if (this.ranking > 0) return;
    const now = ranking(store);
    const at = new Map(now.map((row, index) => [row.id, { index, level: row.level }]));
    let last = -1;
    for (const { id, level } of this.ranked) {
      const row = at.get(id);
      if (!row) {
        if (store.message(id)?.resolved_at === null) this.kernel.problem("priority-moved", `${id} left Priority by itself`);
        continue;
      }
      if (row.level !== level) this.kernel.problem("priority-moved", `${id} went from P${level} to P${row.level} by itself`);
      if (row.index < last) this.kernel.problem("priority-moved", `${id} changed its place by itself: ${now.map((one) => one.id).join(", ")}`);
      last = row.index;
    }
    this.ranked = now;
  }

  /** The answers that their agents have neither been handed nor read, each with the rule that it breaks. */
  private undelivered(): { rule: string; detail: string }[] {
    const lost: { rule: string; detail: string }[] = [];
    for (const { id, owner, key } of this.replies.values()) {
      const got = this.handed.get(`${owner} ${id}`);
      if (got === "read" || got === "acknowledged") continue;
      const message = this.world.server?.store.message(id);
      // The Inbox cannot know whether an interrupted wake arrived. It says so to the person and does not send again.
      if (message?.cloud_wake?.state === "uncertain" && this.kernel.struck.length > 0) continue;
      // Nor one that Wrangler refused or could not vouch for, once the person is told.
      const told = message?.cloud_wake ? /^(uncertain|failed)$/.test(message.cloud_wake.state) : this.world.disk.text(`${DATA}/inbox/claims/${inboxClaimName(id, owner)}/reported`) !== null;
      if (told && this.wrangler.troubled.has(owner)) continue;
      // With Wrangler's refusal the disk may have refused both records, `sending` and `failed`.
      const none = !message?.cloud_wake && this.wrangler.troubled.has(owner) && this.agents.some((one) => one.session === owner && one.token);
      const unrecorded = (message?.cloud_wake?.state === "sending" || none) && this.world.lastFull > 0;
      lost.push({
        rule: unrecorded ? "answer-lost-unrecorded" : "answer-lost",
        detail: `${key} (${id}) did not reach ${this.agents.find((one) => one.session === owner)!.name}${message?.cloud_wake ? `; its wake is ${message.cloud_wake.state}` : ""}`,
      });
    }
    return lost;
  }

  private finish(): void {
    const { kernel, world } = this;
    if (this.failed()) return;
    if (this.busy.size > 0) kernel.problem("stuck", `${[...this.busy].join(", ")} never ended`);
    if (!world.server) {
      kernel.problem("stuck", "the Inbox does not serve");
      return;
    }
    for (const { rule, detail } of this.undelivered()) kernel.problem(rule, detail);
    for (const known of this.handed.keys()) {
      const [session, id] = known.split(" ") as [string, string];
      const reply = this.replies.get(id);
      if (reply && reply.owner !== session && !this.readers.has(known)) kernel.problem("answer-misrouted", `${reply.key} (${id}) went to ${session} and is for ${reply.owner}`);
    }
    for (const line of world.server.store.changesSince(0)) {
      const heard = this.window.records.get(`${line.kind} ${line.id}`);
      if (heard !== line.seq) kernel.problem(this.unlessKept("stream-gap"), `the window has line ${heard ?? "none"} of ${line.kind} ${line.id}, the Inbox ${line.seq}`);
    }
  }
}

const ranking = (store: InboxStore) => store.priorityRanking().map((row) => ({ id: row.thread_id, level: row.level! }));

/** The key as its sender chose it: the agent door puts the session before it. */
const keyOf = (message: InboxMessage) => message.idempotency_key?.split(":").at(-1) ?? null;

/**
 * Whether two records with one line number are the same. A move keeps the line numbers, and one that a crash or a full
 * disk broke off is ended by the next read, so the files may already say the new project. `messages` holds that such a
 * thread is whole, and `ledger` that somebody asked for the move.
 */
function same(a: string, b: string): boolean {
  if (a === b) return true;
  // What a move writes (`movedLine`): the project, and the folder a message's files are found from.
  const still = (json: string) => JSON.stringify(Object.entries({ ...(JSON.parse(json) as object), project_id: null, base_path: null }).sort(([x], [y]) => (x < y ? -1 : 1)));
  return still(a) === still(b);
}

/** The first field in which two records differ. */
function differ(a: string, b: string): string {
  const [one, two] = [JSON.parse(a), JSON.parse(b)] as Record<string, unknown>[];
  for (const key of new Set([...Object.keys(one!), ...Object.keys(two!)])) {
    const [x, y] = [JSON.stringify(one![key]), JSON.stringify(two![key])];
    if (x !== y) return `${key} ${x} and ${y}`;
  }
  return "the same fields in another order";
}

/** A second process, with a disk of its own: it opens copies of the Inbox's files. */
class Reader {
  private readonly process: Process;
  private disk: World["disk"];

  constructor(private readonly world: World, evaluate: Evaluate) {
    this.disk = world.disk;
    // Its clock is a kernel of its own, so that nothing it schedules runs in the simulation.
    const kernel = new Kernel(world.kernel.seed, { faults: [], strikes: null });
    this.process = new Process("reader", kernel, { ports: new Map(), fetch: () => Promise.reject(new Error("no network")) }, () => this.disk, () => null, evaluate, () => {});
  }

  open(): InboxStore | string {
    this.disk = this.world.disk.clone();
    try {
      return this.process.exports.InboxStore.open(DATA);
    } catch (error) {
      return describe(error);
    }
  }
}

/** The person's window: an `EventSource`, which connects again from the last id it read in full. */
class Window {
  /** The last line it heard of each record. */
  readonly records = new Map<string, number>();
  private last: number | null = null;
  private text = "";

  constructor(private readonly world: World) {}

  async open(over: () => boolean): Promise<void> {
    const { kernel } = this.world;
    while (!over()) {
      this.text = "";
      try {
        await this.world.stream("/api/inbox/events?cursor=0&window=win_sim", this.last === null ? {} : { "last-event-id": String(this.last) }, (piece) => this.read(piece));
      } catch (error) {
        if (!(error instanceof Dropped)) throw error;
      }
      await kernel.sleep(2000);
    }
  }

  private read(piece: string): void {
    this.text += piece;
    for (let end = this.text.indexOf("\n\n"); end >= 0; end = this.text.indexOf("\n\n")) {
      const event = this.text.slice(0, end);
      this.text = this.text.slice(end + 2);
      const id = /^id: (\d+)$/m.exec(event)?.[1];
      if (!id) continue;
      const seq = Number(id);
      if (this.last !== null && seq <= this.last) this.world.kernel.problem("stream-gap", `line ${seq} came after line ${this.last}`);
      this.last = seq;
      const line = JSON.parse(/^data: (.*)$/m.exec(event)![1]!) as { kind: string; id: string };
      this.records.set(`${line.kind} ${line.id}`, seq);
    }
  }
}
