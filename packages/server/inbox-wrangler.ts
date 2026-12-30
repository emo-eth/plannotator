/**
 * The Wrangler route (GRO-1169): with `inboxWrangler: true` in config.json, Ranch's Wrangler sends the wakes it can, over
 * its socket on this computer. Off (the default) nothing here runs and every wake goes as it always did.
 *
 *  - A paired cloud agent whose preset Wrangler can wake: `cloud_wake` in place of the webhook. The loop in
 *    inbox-cloud-wake.ts stays (its gap, its retries, the state on the message); only the send is another one.
 *  - A Pi or Oh My Pi session that Wrangler lists: `worker_send`. The poll holds its replies back meanwhile (`holds`).
 *  - Anything else keeps its own wake: another host, a thread on a linked computer, words that read_thread does not show.
 *
 * Wrangler gets a pointer, never the words: ids, the agent's name and one fixed sentence. It keeps one record for each id
 * (`plannotator:<message>:<session>`) and answers it again, so asking twice never sends twice:
 *
 *  - `attempted`: it went. `unknown`: it may have gone, so it is never sent again. `refused`: it did not go;
 *  - no answer: the same id is asked for again until Wrangler says which.
 *
 * A reply for a local session is claimed in the folder its own connection claims in (`inbox/claims/`), so only one of the
 * two ever delivers it, across restarts too. When Wrangler has no such session, refuses, or is not running, the claim goes
 * and the connection delivers the reply as before.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { InboxCloudPreset } from "@plannotator/core/inbox-cloud";
import { isInboxRunNote } from "@plannotator/core/inbox-run-note";
import type { InboxMessage } from "@plannotator/core/inbox-types";
import { inboxClaimName } from "@plannotator/shared/inbox/connection";
import { InboxError } from "@plannotator/shared/inbox/schema";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import type { CloudPostResult } from "./inbox-cloud-post";

/** Wrangler gives its own send 60 s. */
const SEND_MS = 65_000;
const READ_MS = 5_000;
/** How often a reply that waits for its session's turn to end is looked at. */
const LOOK_MS = 5_000;
/** After an answer that never came: by then Wrangler has recorded that request, or never will. */
const LOST_MS = 15_000;
/** What Wrangler's sender (`bot-wake`) can wake. The other presets keep their webhook. */
const PRESETS: ReadonlySet<InboxCloudPreset> = new Set<InboxCloudPreset>(["claude-routine", "grok-bot", "muse", "hermes", "openclaw", "other"]);
const NEVER_CONNECTED = /ConnectionRefused|ECONNREFUSED|FailedToOpenSocket|ENOENT|Unable to connect/i;
const PI_SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The store's folder of the claims made here, each written before its claim: a crash between the two strands no reply. */
const OURS = "wrangler";

type Delivery = { state: "attempted" | "unknown" | "refused"; detail?: string };
/** `unsent`: Wrangler did not take the request. `lost`: it may have. */
type Outcome = Delivery | "unsent" | "lost";
type Worker = { kind: string; session: string; pane: string; ticket: string; state: string };
type CloudAgent = { name: string; session: string; preset: InboxCloudPreset };

export interface InboxWranglerOptions {
  store: InboxStore;
  /** What waits for a session now, oldest first. */
  pending: (session: string) => InboxMessage[];
  /** Whether the session's connection says a turn runs (null: it does not say). */
  busy: (session: string) => boolean | null;
  /** The person turned the Inbox off for this session. */
  paused: (session: string) => boolean;
  /** A cloud run is about to start from a pointer, which carries no rules of the person's. */
  cloudWaking?: (session: string) => void;
  /** Wrangler gave the session this reply. */
  delivered?: (session: string, id: string) => void;
  /** Tests: Wrangler's socket. */
  socket?: string;
  log?: (line: string) => void;
}

export interface InboxWrangler {
  /** One wake for a thread's `items`, as the webhook's answer the cloud wake reads; null: not Wrangler's, so the webhook goes. */
  cloudWake(agent: CloudAgent, items: readonly InboxMessage[]): Promise<CloudPostResult | null>;
  /** Settings' Send a test; null: not Wrangler's. */
  cloudTest(agent: CloudAgent): Promise<{ started: boolean; words: string } | null>;
  /** Whether the poll leaves `item` out: Wrangler has it, or is about to. */
  holds(host: string, session: string, item: InboxMessage): boolean;
  /** A held reply goes to the session's connection after all: its poll answers now. */
  onRelease(listener: (session: string) => void): () => void;
  stop(): void;
}

export function createInboxWrangler(options: InboxWranglerOptions): InboxWrangler {
  const { store } = options;
  const log = options.log ?? ((line: string) => void process.stderr.write(`Inbox: ${line}\n`));
  let stopped = false;

  // ---- Wrangler's socket

  const socketOf = () =>
    options.socket ??
    (process.env.WRANGLER_SOCKET || join(process.env.RANCH_HOME || join(process.env.RANCH_SERVICE_HOME || join(homedir(), "ranch-services", "ranch"), "state"), "wrangler", "api.sock"));
  const ask = async (op: string, data: object, ms = READ_MS): Promise<{ ok: boolean; body: unknown }> => {
    const file = process.env.WRANGLER_GRANT_FILE;
    const grant = file ? readFileSync(file, "utf8").trim() : process.env.RANCH_GRANT_WRANGLER;
    const response = await Bun.fetch(`http://localhost/${op}`, {
      unix: socketOf(),
      method: "POST",
      headers: { "content-type": "application/json", ...(grant ? { authorization: `Bearer ${grant}` } : {}) },
      body: JSON.stringify(data),
      redirect: "error",
      signal: AbortSignal.timeout(ms),
    });
    return { ok: response.ok, body: await response.json().catch(() => null) };
  };
  const deliveryIn = (body: unknown, id: string): Delivery | null => {
    const said = body as { id?: unknown; state?: unknown; detail?: unknown } | null;
    if (said?.id !== id || (said.state !== "attempted" && said.state !== "unknown" && said.state !== "refused")) return null;
    return { state: said.state, ...(typeof said.detail === "string" ? { detail: said.detail } : {}) };
  };
  /** What Wrangler recorded for this id: null when nothing, `lost` when it does not say. */
  const receipt = async (id: string): Promise<Delivery | null | "lost"> => {
    try {
      const { ok, body } = await ask("external_receipt", { id });
      return ok ? (body === null ? null : (deliveryIn(body, id) ?? "lost")) : "lost";
    } catch {
      return "lost";
    }
  };
  const send = async (op: "cloud_wake" | "worker_send", input: { id: string } & Record<string, unknown>): Promise<Outcome> => {
    let answered = false;
    try {
      const { ok, body } = await ask(op, input, SEND_MS);
      const said = ok ? deliveryIn(body, input.id) : null;
      if (said) return said;
      answered = !ok;
    } catch (error) {
      const said = `${(error as { code?: unknown })?.code ?? ""} ${error instanceof Error ? error.message : String(error)}`;
      if (NEVER_CONNECTED.test(said)) return "unsent";
    }
    // A refusal before it recorded anything is final. After no answer, that request may still be on its way in.
    return (await receipt(input.id)) ?? (answered ? "unsent" : "lost");
  };

  /** Fixed for one id: Wrangler refuses an id that comes back with other words. */
  const pointer = (item: InboxMessage) =>
    `Plannotator Inbox: a message waits for you in thread ${item.thread_id}. Read it with the Inbox's read_thread (message_id: ${item.id}), with everything else unread there, and act on it.`;
  const idOf = (item: InboxMessage, session: string) => `plannotator:${item.id}:${session}`;
  /** Whether read_thread shows this item to `session`, so a pointer is enough. */
  const readable = (item: InboxMessage, session: string): boolean =>
    !!store.message(item.id) && !item.tidy && !item.moved_note && !item.not_marked?.length && !isInboxRunNote(item) && !item.for_subagent && !item.sent_again_to &&
    !item.tags?.some((tag) => tag.session === session && tag.handed_away) && !store.ghostParentOf(item.thread_id);

  // ---- Cloud agents

  const cloudWake: InboxWrangler["cloudWake"] = async (agent, items) => {
    const newest = items.at(-1);
    if (!newest || !PRESETS.has(agent.preset) || !items.every((item) => readable(item, agent.session))) return null;
    options.cloudWaking?.(agent.session);
    const went = await send("cloud_wake", { id: idOf(newest, agent.session), bot: agent.name, session: agent.session, source: "plannotator", kind: "done", text: pointer(newest) });
    // Tried again later under the same id, which Wrangler never sends twice.
    if (went === "unsent" || went === "lost") return { kind: "unreachable" };
    if (went.state === "unknown") return { kind: "timeout" };
    if (went.state === "refused") log(`Wrangler refused to wake the cloud agent "${agent.name}"${went.detail ? `: ${went.detail}` : ""}.`);
    return { kind: "answered", status: went.state === "attempted" ? 200 : 400, retryAfter: null, body: null };
  };

  const cloudTest: InboxWrangler["cloudTest"] = async (agent) => {
    if (!PRESETS.has(agent.preset)) return null;
    const went = await send("cloud_wake", { id: `plannotator:test:${crypto.randomUUID()}`, bot: agent.name, session: agent.session, source: "plannotator", kind: "done", text: "Plannotator Inbox: a test of your wake. Nothing waits for you." });
    if (went === "unsent") return { started: false, words: "Wrangler did not take the test. Check that it runs." };
    if (went === "lost" || went.state === "unknown") return { started: false, words: "Wrangler could not say if the test arrived. Check the agent." };
    return went.state === "attempted" ? { started: true, words: "Wrangler sent the test. It can take two minutes to arrive." } : { started: false, words: `Wrangler refused the test${went.detail ? `: ${went.detail}` : ""}.` };
  };

  // ---- Pi and Oh My Pi sessions

  const claimOf = (id: string, session: string) => join(store.dir, "claims", inboxClaimName(id, session));
  const keyOf = (id: string, session: string) => `${id} ${session}`;
  /** Given back to the session's own connection. */
  const released = new Set<string>();
  const listeners = new Set<(session: string) => void>();
  /** The sessions with something held, each on its own timer: a slow send holds up no other session. */
  const watched = new Map<string, NodeJS.Timeout>();

  const watch = (session: string, wait: number) => {
    const timer = setTimeout(async () => {
      let again: number | null = LOOK_MS;
      try {
        again = await next(session);
      } catch (error) {
        log(`the Wrangler wake of ${session} failed: ${error instanceof Error ? error.message : String(error)}. Trying again.`);
      }
      if (again === null || stopped) watched.delete(session);
      else watch(session, again);
    }, wait);
    timer.unref?.();
    watched.set(session, timer);
  };
  const release = (item: InboxMessage, session: string) => {
    released.add(keyOf(item.id, session));
    for (const listener of listeners) listener(session);
  };

  const holds: InboxWrangler["holds"] = (host, session, item) => {
    if (stopped || host !== "pi" || !PI_SESSION.test(session) || released.has(keyOf(item.id, session)) || !readable(item, session)) return false;
    if (!watched.has(session) && !existsSync(join(claimOf(item.id, session), "reported"))) watch(session, 0);
    return true;
  };

  /** Try the session's oldest held reply. When to look again, or null when nothing is left to do. */
  const next = async (session: string): Promise<number | null> => {
    const item = options.pending(session).find((one) => !released.has(keyOf(one.id, session)) && readable(one, session) && !existsSync(join(claimOf(one.id, session), "reported")));
    if (!item) return null;
    const claim = claimOf(item.id, session);
    const own = join(store.dir, OURS, inboxClaimName(item.id, session));
    const mark = (name: string, text = "1") => writeFileSync(join(claim, name), text, { mode: 0o600 });
    const settle = (went: Exclude<Outcome, "lost">): number => {
      if (went !== "unsent" && went.state !== "refused") {
        // `reported`: it may have gone. The window says so, and the agent sees it when it reads the thread.
        mark(went.state === "attempted" ? "delivered" : "reported");
        if (went.state === "attempted") record();
        else rmSync(own, { force: true });
        return LOOK_MS;
      }
      rmSync(claim, { recursive: true, force: true });
      rmSync(own, { force: true });
      store.handover.giveBack(item.id, session);
      release(item, session);
      return 0;
    };
    const record = () => {
      store.recordDelivery(item.id, { host: "pi", session });
      rmSync(own, { force: true });
      options.delivered?.(session, item.id);
    };

    const ours = existsSync(claim) && existsSync(own);
    if (ours) {
      // From before: delivered and not recorded, or asked for with no answer.
      if (existsSync(join(claim, "delivered"))) {
        record();
        return LOOK_MS;
      }
      // This process holds it now, so the window never calls it stuck while it is still asked for.
      mark("pid", String(process.pid));
      const said = await receipt(idOf(item, session));
      if (said === "lost") return LOST_MS;
      if (said) return settle(said);
    }
    const now = !!(store.isOwner(item, session) ? item.deliver_now_at : item.tags?.find((tag) => tag.session === session)?.deliver_now_at);
    if (options.paused(session) || (options.busy(session) === true && !now)) return LOOK_MS;
    const listed = await ask("workers", {}).catch(() => null);
    const matches = listed?.ok && Array.isArray(listed.body) ? (listed.body as Worker[]).filter((one) => one.session === `pi:${session}` || one.session === `omp:${session}`) : [];
    if (matches.length !== 1) return settle("unsent");
    const worker = matches[0]!;
    const action = worker.state === "idle" ? "wake" : worker.state === "working" && now ? "steer" : null;
    if (!action) return LOOK_MS;
    // The person may have taken it back, or moved it, while Wrangler answered.
    if (stopped || !options.pending(session).some((one) => one.id === item.id)) return 0;
    if (!ours) {
      if (existsSync(claim)) {
        // Its connection has it already.
        release(item, session);
        return 0;
      }
      mkdirSync(join(claim, ".."), { recursive: true, mode: 0o700 });
      mkdirSync(join(own, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(own, "1", { mode: 0o600 });
      try {
        mkdirSync(claim, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        rmSync(own, { force: true });
        release(item, session);
        return 0;
      }
    }
    try {
      mark("pid", String(process.pid));
      if (!store.handover.hand(item, session, OURS)) throw new Error("taken back");
    } catch (error) {
      // Nothing was asked for yet, so nobody else may read this claim as a delivery.
      if (!ours) {
        rmSync(claim, { recursive: true, force: true });
        rmSync(own, { force: true });
      }
      throw error;
    }
    const went = await send("worker_send", { id: idOf(item, session), session: worker.session, pane: worker.pane, ticket: worker.ticket, source: "plannotator", action, text: pointer(item) });
    return went === "lost" ? LOST_MS : settle(went);
  };

  return {
    cloudWake,
    cloudTest,
    holds,
    onRelease(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    stop() {
      stopped = true;
      for (const timer of watched.values()) clearTimeout(timer);
    },
  };
}

/**
 * `/api/inbox/wrangler/messages/<id>/reply` and `/resolve`: Corral sends on what the person answered on its copy of a
 * message. The body is bound to that copy (`target`: who asked, and the card's revision), then goes through the ordinary
 * route with these fields only: never a verdict, a plan's Start, a hand-off or a launch.
 */
export async function corralReply(store: InboxStore, messageId: string, body: Record<string, unknown>, reply: (body: Record<string, unknown>) => Promise<Response>): Promise<Response> {
  const key = body.idempotency_key;
  if (typeof key !== "string" || !/^inbox:[a-f0-9-]+$/.test(key)) throw new InboxError("validation_error", "idempotency_key: Corral's request id.", { field: "idempotency_key" });
  if (store.replyByKey(messageId, key)) return Response.json({ wrangler: key, replayed: true });
  const message = store.message(messageId);
  if (!message) throw new InboxError("message_not_found", `No message ${messageId}.`);
  const target = body.target as { session?: unknown; host?: unknown; revision?: unknown } | null | undefined;
  if (!target || message.author.kind !== "agent" || message.author.session !== target.session || message.author.host !== target.host)
    throw new InboxError("session_not_live", "Another agent asked this than the one on Corral's copy. Nothing was sent.");
  const questions = Array.isArray(body.questions) ? (body.questions as Record<string, unknown>[]) : [];
  const action = body.action as { key?: unknown; revision?: unknown; note?: unknown } | null | undefined;
  const card = action ?? questions[0] ?? (body.question as { key?: unknown; revision?: unknown } | null | undefined);
  if (questions.length > 1 || questions.some((one) => one.message_id !== undefined) || (action && questions.length > 0)) throw new InboxError("validation_error", "One card of this message.", { field: "questions" });
  if (card || (target.revision !== null && target.revision !== undefined)) {
    const current = store.questionsOf(messageId).find((one) => one.key === card?.key);
    const note = typeof action?.note === "string" ? action.note : undefined;
    // A try that ended between the mark and the Send left the mark: the same Done goes on from there.
    const marked = !!action && current?.state === "picked" && current.revision === Number(target.revision) + 1 && current.action_result?.by === "person" && current.action_result.staged === true && current.action_result.outcome === "done" && (current.action_result.note ?? "") === (note ?? "").trim();
    if (!current || card?.revision !== target.revision || (!marked && (current.revision !== target.revision || (current.state !== "open" && current.state !== "picked"))))
      throw new InboxError("question_revision_conflict", "The card changed since Corral's copy. Nothing was sent.");
    if (action && !marked) store.markAction(messageId, current.key, { outcome: "done", note, staged: true });
  }
  const response = await reply({
    idempotency_key: key,
    ...(typeof body.words === "string" ? { words: body.words } : {}),
    questions: questions.map(({ key, revision, answer }) => ({ key, revision, answer })),
    ...(action ? { actions: [{ key: action.key }] } : {}),
  });
  if (!response.ok) return response;
  const said = (await response.json()) as { nothing_to_send?: boolean; replayed?: boolean };
  return Response.json({ wrangler: key, replayed: said.replayed === true, ...(said.nothing_to_send ? { nothing_to_send: true } : {}) });
}
