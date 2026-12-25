/**
 * Plannotator Inbox: the list's Priority group, the person's side. The
 * window's route (same origin for every POST, as every window write; the
 * page's `serverSession`; the owner over the tailnet like every window route):
 *
 *   POST /api/inbox/threads/:id/priority   `{ priority: true }`: Add to Priority (P1, last in it); `{ before }`
 *   POST /api/inbox/threads/:id/priority   `{ priority: false }`: Remove from Priority; `{ before }`
 *   POST /api/inbox/threads/:id/priority   `{ level: 0-3 }`: set its level (P0 Urgent to P3 Low), last in that level,
 *                                          added when it is not in Priority; `{ before }`
 *   POST /api/inbox/threads/:id/priority   `{ place: { before | after: <thread id> } }`: move it next to another
 *                                          thread in Priority, taking that thread's level (Move up, Move down); `{ before }`
 *   POST /api/inbox/threads/:id/priority   `{ restore: { at, off_at, level?, rank? } }`: Undo, that `before` written back; `{ before }`
 *   POST /api/inbox/threads/:id/priority   `{ item: true, priority: {…} | true | false }`: an agent's item in the
 *                                          ranking written or taken back (`plannotator inbox threads priority`), never the person's add
 *
 * The state lives in `inbox/priority.json`, outside the event log
 * (shared/inbox/priority.ts): agents, the MCP, search and the phone's event
 * stream never see it. The list model carries each row's `priority` (with its
 * `level` and `rank`), and a change tells every window, and a linked machine
 * that asks (`event: priority`, as `event: pins` does). The phone's door
 * carries the same write (`POST threads/:id/priority` under an
 * `idempotency_key`, contract 7.66). The add lives on the thread's own machine
 * (approval "inbox-linked-marks"): a linked machine's window sends it here
 * through its forward (`set` in inbox-outbox.ts) and reads it back from this
 * Inbox's list. A level and a place are each a state, never a step ("one
 * up"), so a held forward sent twice lands once.
 */

import { checkServerSession, INBOX_SERVER_SESSION_MISMATCH_ERROR, serverSessionMismatchBody } from "@plannotator/core/server-session";
import { checkPriorityItem } from "@plannotator/shared/inbox/priority";
import { InboxError } from "@plannotator/shared/inbox/schema";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import type { InboxLineBy } from "@plannotator/core/inbox-types";

export const INBOX_PRIORITY_PATH = /^\/api\/inbox\/threads\/([A-Za-z0-9_]+)\/priority$/;

const FIELDS = ["priority", "level", "place", "restore"] as const;

export function createInboxPriority(options: {
  store: InboxStore;
  serverSession: string;
  readBody: (req: Request) => Promise<Record<string, unknown>>;
  json: (body: unknown, status?: number) => Response;
  /** Who asked, when an agent's command did (inbox-line-by.ts): kept on its add so the window says so. */
  byOf?: (req: Request, body: Record<string, unknown>) => InboxLineBy | undefined;
}) {
  const { store, serverSession, json } = options;

  const route = async (req: Request, url: URL): Promise<Response | null> => {
    const match = INBOX_PRIORITY_PATH.exec(url.pathname);
    if (!match) return null;
    if (req.method !== "POST") return json({ error: "Use POST." }, 405);
    const body = await options.readBody(req);
    if (checkServerSession(body, serverSession) === "mismatch") return json(serverSessionMismatchBody(INBOX_SERVER_SESSION_MISMATCH_ERROR), 409);
    if (body.item === true) {
      const by = options.byOf?.(req, body);
      if (body.priority === false) return json({ ranked: false, ...store.unrankPriority(match[1]!, by), ...(by ? { by } : {}) });
      store.rankPriority(match[1]!, body.priority === true ? {} : checkPriorityItem(body.priority), by);
      return json({ ranked: true, ...(by ? { by } : {}) });
    }
    const sent = FIELDS.filter((field) => body[field] !== undefined);
    if (sent.length !== 1) throw new InboxError("validation_error", "Send one of priority, level, place or restore.", { field: sent[1] ?? "priority" });
    const threadId = match[1]!;
    switch (sent[0]) {
      case "restore":
        return json({ before: store.restorePriority(threadId, body.restore) });
      case "level":
        return json({ before: store.setPriorityLevel(threadId, body.level) });
      case "place":
        return json({ before: store.placePriority(threadId, body.place) });
      default:
        if (typeof body.priority !== "boolean") throw new InboxError("validation_error", "priority: a boolean.", { field: "priority" });
        const by = options.byOf?.(req, body);
        return json({ before: store.setPriority(threadId, body.priority, by), ...(by ? { by } : {}) });
    }
  };

  return { route };
}
