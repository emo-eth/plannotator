/**
 * `plannotator inbox state …` (GRO-509): an agent reads a thread's lifecycle state, sets one of the four marks a
 * person or agent can set (finished, rejected, working, stalled) or clears it, and lists threads by state, so a
 * sweep of stalled threads can close out or continue them. A command and not a tool for the list and the set's
 * undo words: the `thread_state` MCP tool is the same thing for an agent that has the tool.
 *
 * A thin client over the routes the window uses on this computer's listener (`GET` and `POST
 * /api/inbox/threads/:id/lifecycle`, `GET /api/inbox/lifecycle`), starting a stopped Inbox detached as `inbox
 * projects` does. The rules (what a mark archives, what it reads as) live once, in the store.
 *
 * stdout: a text answer, or JSON with --json (the route's own answer). A refusal goes to stderr as
 * `<code>: <message>` and exits 1; bad usage exits 2. `--json` is `deps.json` (the CLI takes it out of the arguments
 * first); one left in the arguments counts too.
 */

import { INBOX_LIFECYCLE_MARKS, INBOX_LIFECYCLE_NOTE_MAX, INBOX_LIFECYCLE_STATES, isInboxLifecycleMark, isInboxLifecycleState, type InboxLifecycleListItem, type InboxLifecycleMark, type InboxLifecycleState, type InboxLifecycleWrite, type InboxRowLifecycle } from "@plannotator/core/inbox-lifecycle";
import { isInboxId } from "@plannotator/core/inbox-types";
import { inboxEnsureFailedWords, type InboxRegistryEntry } from "@plannotator/shared/inbox/registry";
import { hasHelpFlag, INBOX_STATE_USAGE } from "./cli";
import { localRouteFetch, type InboxRouteFetch } from "./inbox-route-fetch";
import { writeWholeToStdout } from "./write-whole-stdout";

/** One request never waits longer: a wedged Inbox must not hang the agent. */
const REQUEST_TIMEOUT_MS = 30_000;
/** The most threads one list answers (the route's cap). */
const LIST_LIMIT_MAX = 1000;

/** The options that take a value, and what each takes. */
const VALUE_FLAGS: Readonly<Record<string, string>> = { "--note": "text", "--project": "a project id", "--limit": "a number" };

export type ParsedStateCommand =
  | { ok: true; op: "get"; thread: string }
  | { ok: true; op: "set"; thread: string; state: InboxLifecycleMark | null; note?: string }
  | { ok: true; op: "list"; states: InboxLifecycleState[]; project?: string; limit?: number }
  | { ok: false; error: string };

const fail = (error: string): ParsedStateCommand => ({ ok: false, error });

export function parseStateCommand(argv: readonly string[]): ParsedStateCommand {
  const positional: string[] = [];
  const values = new Map<string, string>();
  let list = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--list") list = true;
    else if (arg === "--json") continue;
    else if (!arg.startsWith("--")) positional.push(arg);
    else {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      const takes = VALUE_FLAGS[flag];
      if (takes === undefined) return fail(`Unknown inbox state option: ${arg}`);
      if (values.has(flag)) return fail(`${flag} given twice.`);
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === "") return fail(`${flag} takes ${takes}.`);
      values.set(flag, value);
    }
  }
  const note = values.get("--note");
  if (note !== undefined && note.length > INBOX_LIFECYCLE_NOTE_MAX) return fail(`--note takes at most ${INBOX_LIFECYCLE_NOTE_MAX} characters.`);

  if (list) {
    if (note !== undefined) return fail("--note goes with setting a state, not with --list.");
    const states: InboxLifecycleState[] = [];
    for (const word of positional.flatMap((arg) => arg.split(","))) {
      if (word === "") continue;
      if (!isInboxLifecycleState(word)) return fail(`inbox state --list takes state names (${INBOX_LIFECYCLE_STATES.join(", ")}), not ${word}.`);
      if (!states.includes(word)) states.push(word);
    }
    const project = values.get("--project");
    const limitWords = values.get("--limit");
    let limit: number | undefined;
    if (limitWords !== undefined) {
      limit = /^\d+$/.test(limitWords) ? Number(limitWords) : 0;
      if (limit < 1 || limit > LIST_LIMIT_MAX) return fail(`--limit takes a number from 1 to ${LIST_LIMIT_MAX}.`);
    }
    return { ok: true, op: "list", states, ...(project !== undefined ? { project } : {}), ...(limit !== undefined ? { limit } : {}) };
  }

  if (values.has("--project") || values.has("--limit")) return fail("--project and --limit go with --list.");
  const [thread, word, ...more] = positional;
  if (thread === undefined) return fail("inbox state needs a thread id, or --list.");
  if (more.length > 0) return fail("inbox state takes one thread id and at most one state.");
  if (word === undefined) return note !== undefined ? fail("--note goes with setting a state.") : { ok: true, op: "get", thread };
  if (word === "clear") return note !== undefined ? fail("--note cannot go with clear.") : { ok: true, op: "set", thread, state: null };
  if (!isInboxLifecycleMark(word)) {
    return fail(
      isInboxLifecycleState(word)
        ? `${word} is not set by hand: a thread reads as ${word} while something waits on the person.`
        : `Unknown state: ${word}. Set one of ${INBOX_LIFECYCLE_MARKS.join(", ")}, or clear.`,
    );
  }
  return { ok: true, op: "set", thread, state: word, ...(note !== undefined ? { note } : {}) };
}

interface Answer {
  status: number;
  body: Record<string, unknown> | null;
}

export interface StateCommandDeps {
  json: boolean;
  ensureRunning: () => Promise<InboxRegistryEntry>;
  /** This program as a shell line, for the undo the answer prints. Default `plannotator`. */
  self?: string;
  out?: (text: string) => void | Promise<void>;
  err?: (text: string) => void;
  /** Tests: how long one request may take. */
  timeoutMs?: number;
  /** A paired cloud agent's way to the person's Inbox (inbox-call-command.ts `inboxPairedRouteFetch`), in place of this computer's. */
  fetchRoute?: InboxRouteFetch;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const isRowLifecycle = (value: unknown): value is InboxRowLifecycle => isObject(value) && isInboxLifecycleState(value.state) && typeof value.moved_at === "string";

function isWrite(value: unknown): value is InboxLifecycleWrite {
  return isObject(value) && typeof value.thread_id === "string" && isRowLifecycle(value.lifecycle) && isObject(value.before) && typeof value.before.archived === "boolean" && (value.before.mark === null || isObject(value.before.mark));
}

/** One tab-separated line per thread: state, thread id, last movement, project, subject. */
function listLine(item: InboxLifecycleListItem): string {
  const subject = (item.subject ?? item.thread_name ?? "").replace(/\s+/g, " ").trim();
  const project = item.project.name.replace(/\s+/g, " ").trim();
  return [item.state, item.thread_id, item.moved_at, project, subject].join("\t");
}

function readText(threadId: string, lifecycle: InboxRowLifecycle): string {
  const lines = [`${threadId}: ${lifecycle.state}`, `  moved ${lifecycle.moved_at}`];
  const { mark } = lifecycle;
  if (mark) lines.push(`  marked ${mark.state} by ${mark.by} at ${mark.at}${mark.note ? `: ${mark.note}` : ""}`);
  return `${lines.join("\n")}\n`;
}

/**
 * What puts the thread back as it was. A mark and an archive are what a write changed, and `clear` removes only the
 * mark, so a thread this closed is opened again by the state it read before.
 */
function undoWord(before: InboxLifecycleWrite["before"], was: InboxLifecycleState, now: InboxLifecycleState): InboxLifecycleMark | "clear" {
  if (before.archived) return before.mark?.state === "rejected" ? "rejected" : "finished";
  if (before.mark) return before.mark.state;
  return now === "finished" || now === "rejected" ? (was === "stalled" ? "stalled" : "working") : "clear";
}

/** Run `plannotator inbox state …`; resolves to the exit code. */
export async function runInboxStateCommand(argv: readonly string[], deps: StateCommandDeps): Promise<number> {
  const out = deps.out ?? writeWholeToStdout;
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  const self = deps.self ?? "plannotator";
  if (hasHelpFlag([...argv])) {
    await out(`${INBOX_STATE_USAGE}\n`);
    return 0;
  }
  const json = deps.json || argv.includes("--json");
  const parsed = parseStateCommand(argv);
  if (!parsed.ok) {
    err(`${parsed.error}\n${INBOX_STATE_USAGE}\n`);
    return 2;
  }
  const refused = (code: string, message: string) => {
    err(`${code}: ${message}\n`);
    return 1;
  };
  if (parsed.op !== "list" && !isInboxId("msg", parsed.thread)) return refused("validation_error", `${parsed.thread} is not a thread id (msg_…).`);
  if (parsed.op === "list" && parsed.project !== undefined && !isInboxId("prj", parsed.project)) {
    return refused("validation_error", `${parsed.project} is not a project id. Run '${self} inbox projects' for the ids (prj_…).`);
  }
  let route: InboxRouteFetch;
  if (deps.fetchRoute) route = deps.fetchRoute;
  else {
    let entry: InboxRegistryEntry;
    try {
      entry = await deps.ensureRunning();
    } catch (error) {
      err(`${inboxEnsureFailedWords(error)}\n`);
      return 1;
    }
    route = localRouteFetch(entry.port, deps.timeoutMs ?? REQUEST_TIMEOUT_MS);
  }
  const request = async (path: string, post?: Record<string, unknown>): Promise<Answer> => {
    const response = await route(path, post ? { method: "POST", body: JSON.stringify(post) } : undefined);
    const body = (await response.json().catch(() => null)) as unknown;
    return { status: response.status, body: isObject(body) ? body : null };
  };
  /** A route's refusal. The id was well formed, so a plain `not_found` (not `thread_not_found`) means no such route: an Inbox from before states. */
  const refusal = (answer: Answer, fallback: string) => {
    const code = answer.body?.code;
    if (code === "not_found" || (answer.status === 404 && typeof code !== "string")) {
      return refused("not_supported", "This Plannotator Inbox is older than this command and cannot read or set a thread's state. Tell the person to update it.");
    }
    if (typeof code !== "string") return refused("unexpected_answer", `Plannotator Inbox answered ${answer.status} without a reason. ${fallback}`);
    return refused(code, String(answer.body?.error ?? fallback));
  };
  const print = (answer: unknown, text: string) => out(json ? `${JSON.stringify(answer, null, 2)}\n` : text);
  const threadPath = (thread: string) => `/api/inbox/threads/${encodeURIComponent(thread)}/lifecycle`;
  try {
    if (parsed.op === "list") {
      const query = [
        ...(parsed.states.length > 0 ? [`state=${parsed.states.join(",")}`] : []),
        ...(parsed.project !== undefined ? [`project=${encodeURIComponent(parsed.project)}`] : []),
        ...(parsed.limit !== undefined ? [`limit=${parsed.limit}`] : []),
      ];
      const answer = await request(`/api/inbox/lifecycle${query.length > 0 ? `?${query.join("&")}` : ""}`);
      const threads = answer.body?.threads;
      if (answer.status !== 200 || !answer.body || !Array.isArray(threads)) return refusal(answer, "The Inbox did not list the threads.");
      await print(answer.body, threads.map((item: InboxLifecycleListItem) => `${listLine(item)}\n`).join(""));
      return 0;
    }

    if (parsed.op === "get") {
      const answer = await request(threadPath(parsed.thread));
      if (answer.status !== 200 || !answer.body || !isRowLifecycle(answer.body.lifecycle)) return refusal(answer, "The Inbox did not give the thread's state.");
      await print(answer.body, readText(typeof answer.body.thread_id === "string" ? answer.body.thread_id : parsed.thread, answer.body.lifecycle));
      return 0;
    }

    // The state the thread reads before the write, for the line that says what changed (the route answers the mark and the archive, not the state).
    let was: InboxLifecycleState = "action";
    if (!json) {
      const before = await request(threadPath(parsed.thread));
      if (before.status !== 200 || !before.body || !isRowLifecycle(before.body.lifecycle)) return refusal(before, "The Inbox did not give the thread's state.");
      was = before.body.lifecycle.state;
    }
    const answer = await request(threadPath(parsed.thread), { state: parsed.state, ...(parsed.note !== undefined ? { note: parsed.note } : {}) });
    if (answer.status !== 200 || !isWrite(answer.body)) return refusal(answer, "The thread's state did not change.");
    const written = answer.body;
    const now = written.lifecycle.state;
    const lines = [`${written.thread_id}: ${was} -> ${now}`];
    if (parsed.state !== null && now !== parsed.state) lines.push(`Marked ${parsed.state}; it reads as ${now} for now.`);
    // Nothing to undo when the mark stood already.
    if (parsed.state !== (written.before.mark?.state ?? null)) {
      const undo = undoWord(written.before, was, now);
      if (undo !== (parsed.state ?? "clear")) lines.push(`To undo: ${self} inbox state ${written.thread_id} ${undo}`);
    }
    await print(written, `${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    err(`Plannotator Inbox did not answer: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
