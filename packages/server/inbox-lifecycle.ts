/**
 * Plannotator Inbox: a thread's lifecycle state, the routes (GRO-509; the states are core inbox-lifecycle.ts, the marks
 * shared/inbox/lifecycle.ts). The window's and the CLI's writes, same origin for every POST like every window write:
 *
 *   POST /api/inbox/threads/:id/lifecycle   `{ state: "finished" | "rejected" | "working" | "stalled" | null, note? }`: set or clear the
 *                                           mark; finished and rejected archive the thread, working and stalled unarchive it
 *   POST /api/inbox/threads/:id/lifecycle   `{ restore: { mark, archived } }`: Undo, that `before` written back
 *   GET  /api/inbox/threads/:id/lifecycle   `{ thread_id, lifecycle }`
 *   GET  /api/inbox/lifecycle               `?state=a,b&project=prj_…&limit=n`: the threads in those states, with the counts
 *
 * A write answers `{ thread_id, before, lifecycle }`; `before` is what Undo sends back. A write through the agent door
 * (a paired cloud agent's command) is the agent's, as an MCP `thread_state` is; every other is the person's. The marks
 * live in `inbox/lifecycle.json`, outside the event log; a change tells every window (`event: lifecycle`).
 */

import { checkServerSession, INBOX_SERVER_SESSION_MISMATCH_ERROR, serverSessionMismatchBody } from "@plannotator/core/server-session";
import {
  INBOX_LIFECYCLE_STATES,
  INBOX_STALL_HOURS,
  inboxLifecycleOf,
  isInboxLifecycleMark,
  isInboxLifecycleState,
  type InboxLifecycleList,
  type InboxLifecycleListItem,
  type InboxLifecycleState,
  type InboxLifecycleWrite,
  type InboxRowLifecycle,
} from "@plannotator/core/inbox-lifecycle";
import { isInboxId, type InboxListRow } from "@plannotator/core/inbox-types";
import { INBOX_AGENT_READER, INBOX_AGENT_READER_HEADER } from "@plannotator/shared/inbox/agent-pairing";
import { InboxError } from "@plannotator/shared/inbox/schema";
import type { InboxStore } from "@plannotator/shared/inbox/store";

export const INBOX_LIFECYCLE_THREAD_PATH = /^\/api\/inbox\/threads\/([A-Za-z0-9_]+)\/lifecycle$/;
export const INBOX_LIFECYCLE_LIST_PATH = "/api/inbox/lifecycle";

/** `GET /api/inbox/lifecycle`: rows returned when `limit` is not asked, and the most it may ask. */
export const INBOX_LIFECYCLE_LIMIT = 200;
export const INBOX_LIFECYCLE_LIMIT_MAX = 1000;

/** A row decorator, as the list's (inbox-launch.ts `rowDecorator`): a launched row gets its run word. */
export type InboxRowDecorator = <T extends InboxListRow>(row: T) => T;

/**
 * The list's row decorator with each decorated row's lifecycle worked out again: a launch's `run` and a routine's
 * `scheduled_running` are added there, after the store built the row, and they make a thread working.
 */
export function lifecycleDecorator(store: InboxStore, decorate: InboxRowDecorator, now: () => number = Date.now): InboxRowDecorator {
  return (row) => {
    const next = decorate(row);
    return next === row ? row : { ...next, lifecycle: inboxLifecycleOf(next, store.lifecycleMark(next.thread_id), now()) };
  };
}

/** One thread's state now (a message id in it names it), the launch's run included; `thread_not_found` when there is none. */
export function threadLifecycle(store: InboxStore, decorate: InboxRowDecorator, threadId: string): InboxRowLifecycle {
  const id = store.message(threadId)?.thread_id;
  const row = id ? store.listRow(id) : null;
  if (!row) throw new InboxError("thread_not_found", `No thread ${threadId}.`);
  const decorated = decorate(row);
  return inboxLifecycleOf(decorated, store.lifecycleMark(decorated.thread_id), Date.now());
}

/** The `?state=` value: one or more states, comma separated. */
export function checkLifecycleStates(value: unknown): InboxLifecycleState[] {
  const words = typeof value === "string" ? value.split(",").map((word) => word.trim()) : [];
  if (words.length === 0 || !words.every(isInboxLifecycleState)) {
    throw new InboxError("validation_error", `state: ${INBOX_LIFECYCLE_STATES.join(", ")}; several separated by commas.`, { field: "state" });
  }
  return [...new Set(words)] as InboxLifecycleState[];
}

/**
 * The threads' states as `GET /api/inbox/lifecycle` answers: `rows` are this Inbox's own, decorated. Newest movement
 * first, except when only `stalled` is asked: the longest stalled first, so a sweep starts with the oldest. Counts
 * cover the whole scope (`project`, a canonical id, or every project), whatever `states` asked for.
 */
export function inboxLifecycleListOf(rows: readonly InboxListRow[], query: { states?: readonly InboxLifecycleState[]; project?: string | null; limit?: number }, now: number): InboxLifecycleList {
  const counts: InboxLifecycleList["counts"] = { action: 0, working: 0, stalled: 0, finished: 0, rejected: 0 };
  const listed: InboxLifecycleListItem[] = [];
  const wanted = query.states ? new Set(query.states) : null;
  for (const row of rows) {
    if (query.project && row.project.id !== query.project) continue;
    const lifecycle = row.lifecycle ?? inboxLifecycleOf(row, null, now);
    counts[lifecycle.state] += 1;
    if (wanted && !wanted.has(lifecycle.state)) continue;
    listed.push({
      thread_id: row.thread_id,
      subject: row.subject,
      thread_name: row.thread_name,
      project: { id: row.project.id, name: row.project.name },
      state: lifecycle.state,
      ...(lifecycle.mark ? { mark: lifecycle.mark } : {}),
      moved_at: lifecycle.moved_at,
      last_at: row.last_at,
      open: row.questions.open,
    });
  }
  const oldestFirst = query.states?.length === 1 && query.states[0] === "stalled";
  listed.sort((a, b) => (oldestFirst ? a.moved_at.localeCompare(b.moved_at) : b.moved_at.localeCompare(a.moved_at)) || a.thread_id.localeCompare(b.thread_id));
  return { now: new Date(now).toISOString(), stall_hours: INBOX_STALL_HOURS, counts, threads: listed.slice(0, query.limit ?? INBOX_LIFECYCLE_LIMIT) };
}

export function createInboxLifecycle(options: {
  store: InboxStore;
  serverSession: string;
  readBody: (req: Request) => Promise<Record<string, unknown>>;
  json: (body: unknown, status?: number) => Response;
  /** One decorator per read (the launches are read once). */
  decorator: () => InboxRowDecorator;
}) {
  const { store, serverSession, json } = options;

  const limitOf = (url: URL): number => {
    const value = url.searchParams.get("limit");
    if (value === null) return INBOX_LIFECYCLE_LIMIT;
    const n = /^[0-9]+$/.test(value) ? Number(value) : Number.NaN;
    if (!Number.isSafeInteger(n) || n < 1 || n > INBOX_LIFECYCLE_LIMIT_MAX) {
      throw new InboxError("validation_error", `limit: a whole number from 1 to ${INBOX_LIFECYCLE_LIMIT_MAX}.`, { field: "limit" });
    }
    return n;
  };

  const projectOf = (url: URL): string | null => {
    const value = url.searchParams.get("project");
    if (value === null || value === "") return null;
    if (!isInboxId("prj", value)) throw new InboxError("validation_error", "project: a prj_ id.", { field: "project" });
    if (!store.project(value)) throw new InboxError("project_not_found", `No project ${value}.`);
    return store.canonicalProjectId(value);
  };

  const lifecycleOf = (threadId: string): InboxRowLifecycle => threadLifecycle(store, options.decorator(), threadId);

  /** `crossSite`: the read routes' same-origin check (a read carries the person's threads). */
  const route = async (req: Request, url: URL, crossSite: (req: Request) => Response | null): Promise<Response | null> => {
    if (url.pathname === INBOX_LIFECYCLE_LIST_PATH) {
      if (req.method !== "GET") return json({ error: "Use GET." }, 405);
      const refused = crossSite(req);
      if (refused) return refused;
      const state = url.searchParams.get("state");
      const decorate = options.decorator();
      const now = Date.now();
      const rows = store.listRows().map(decorate);
      return json(inboxLifecycleListOf(rows, { ...(state === null ? {} : { states: checkLifecycleStates(state) }), project: projectOf(url), limit: limitOf(url) }, now));
    }
    const match = INBOX_LIFECYCLE_THREAD_PATH.exec(url.pathname);
    if (!match) return null;
    const threadId = match[1]!;
    if (req.method === "GET") {
      const refused = crossSite(req);
      if (refused) return refused;
      return json({ thread_id: threadId, lifecycle: lifecycleOf(threadId) });
    }
    if (req.method !== "POST") return json({ error: "Use GET or POST." }, 405);
    const body = await options.readBody(req);
    if (checkServerSession(body, serverSession) === "mismatch") return json(serverSessionMismatchBody(INBOX_SERVER_SESSION_MISMATCH_ERROR), 409);
    if (!isInboxId("msg", threadId)) throw new InboxError("validation_error", "A thread id (msg_).", { field: "thread" });
    const sent = (["state", "restore"] as const).filter((field) => body[field] !== undefined);
    if (sent.length !== 1) throw new InboxError("validation_error", "Send one of state or restore.", { field: sent[1] ?? "state" });
    if (body.note !== undefined && (sent[0] === "restore" || typeof body.note !== "string")) {
      throw new InboxError("validation_error", sent[0] === "restore" ? "note: only with state." : "note: text.", { field: "note" });
    }
    const by = req.headers.get(INBOX_AGENT_READER_HEADER) === INBOX_AGENT_READER ? "agent" : "person";
    let before: InboxLifecycleWrite["before"];
    if (sent[0] === "restore") {
      before = store.restoreLifecycle(threadId, body.restore).before;
    } else {
      if (body.state !== null && !isInboxLifecycleMark(body.state)) {
        throw new InboxError("validation_error", "state: finished, rejected, working, stalled or null.", { field: "state" });
      }
      before = store.setLifecycle(threadId, body.state, by, body.note as string | undefined).before;
    }
    const write: InboxLifecycleWrite = { thread_id: store.message(threadId)!.thread_id, before, lifecycle: lifecycleOf(threadId) };
    return json(write);
  };

  return { route };
}
