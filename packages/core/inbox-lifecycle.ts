/**
 * Plannotator Inbox: a thread's lifecycle state (GRO-509). Pure, shared by the server, the window and the CLI.
 *
 * Every thread is in exactly one state:
 *
 *   action    something in it waits on the person: an open question or action item (or one marked and waiting in the
 *             reply), picks not sent, the person's own unsent words, or a guided review not answered. The Inbox's
 *             default view shows only these (and the person's Priority).
 *   working   nothing waits on the person and the thread moved within the stall threshold: an agent wrote, the person
 *             sent, its checklist moved, a launched agent or a routine run is going, or someone marked it working.
 *   stalled   nothing waits on the person and nothing moved for longer than the threshold, or someone marked it
 *             stalled and nothing moved since. `rollcall` and the person pick these up to close out or continue.
 *   finished  closed as done: archived. Every thread archived before this feature reads as finished.
 *   rejected  closed as declined, cancelled or dropped: archived, with the reason kept in `inbox/lifecycle.json`.
 *
 * The person or an agent can set four of them (`InboxLifecycleMark`). Finished and rejected archive the thread;
 * working and stalled (or clearing the mark) unarchive it. A thread that something waits on is `action` whatever
 * its mark says; an archived thread is finished or rejected whatever its mark says.
 */

import type { InboxListRow } from "./inbox-types";
import { inboxHasUnsent, inboxRowArchived } from "./inbox-types";

export type InboxLifecycleState = "action" | "working" | "stalled" | "finished" | "rejected";

/** The states someone can set. Clearing the mark is `null`. */
export type InboxLifecycleMark = "finished" | "rejected" | "working" | "stalled";

export const INBOX_LIFECYCLE_STATES: readonly InboxLifecycleState[] = ["action", "working", "stalled", "finished", "rejected"];
export const INBOX_LIFECYCLE_MARKS: readonly InboxLifecycleMark[] = ["finished", "rejected", "working", "stalled"];

/** The words the window and the CLI show for each state. */
export const INBOX_LIFECYCLE_LABELS: Readonly<Record<InboxLifecycleState, string>> = {
  action: "Needs you",
  working: "Working",
  stalled: "Stalled",
  finished: "Finished",
  rejected: "Rejected",
};

/** No movement for this long makes a thread with nothing waiting on the person stalled. */
export const INBOX_STALL_HOURS = 48;
export const INBOX_STALL_MS = INBOX_STALL_HOURS * 3_600_000;

/** Longest note kept with a mark. */
export const INBOX_LIFECYCLE_NOTE_MAX = 500;

export function isInboxLifecycleMark(value: unknown): value is InboxLifecycleMark {
  return value === "finished" || value === "rejected" || value === "working" || value === "stalled";
}

export function isInboxLifecycleState(value: unknown): value is InboxLifecycleState {
  return value === "action" || isInboxLifecycleMark(value);
}

/** One entry of `inbox/lifecycle.json`: the mark someone set on a thread. */
export interface InboxLifecycleEntry {
  thread_id: string;
  state: InboxLifecycleMark;
  /** ISO, when it was set. */
  at: string;
  by: "person" | "agent";
  note?: string;
}

/** `InboxListRow.lifecycle`: the thread's state now, the mark behind it (if any), and when it last moved. */
export interface InboxRowLifecycle {
  state: InboxLifecycleState;
  /** The mark someone set, when one stands. */
  mark?: Omit<InboxLifecycleEntry, "thread_id">;
  /** ISO: the thread's latest movement (message, checklist step, or mark), the clock the stall threshold runs on. */
  moved_at: string;
}

/** What a write of a mark answers: the mark before (for Undo) and the state after. */
export interface InboxLifecycleWrite {
  thread_id: string;
  /** The mark before the write (null: none) and whether the thread was archived, so Undo can put both back. */
  before: { mark: Omit<InboxLifecycleEntry, "thread_id"> | null; archived: boolean };
  lifecycle: InboxRowLifecycle;
}

/** One thread in `GET /api/inbox/lifecycle`'s answer (the CLI's `inbox state --list`, rollcall's sweep). */
export interface InboxLifecycleListItem {
  thread_id: string;
  subject: string | null;
  thread_name: string | null;
  project: { id: string; name: string };
  state: InboxLifecycleState;
  mark?: Omit<InboxLifecycleEntry, "thread_id">;
  moved_at: string;
  last_at: string;
  /** Open questions and action items. */
  open: number;
}

/** `GET /api/inbox/lifecycle`'s answer. */
export interface InboxLifecycleList {
  now: string;
  stall_hours: number;
  /** Count per state over the whole scope (the project, or every project), whatever `state` asked for. */
  counts: Record<InboxLifecycleState, number>;
  threads: InboxLifecycleListItem[];
}

/** The facts the state is read from: all on the list row. */
export type InboxLifecycleFacts = Pick<
  InboxListRow,
  "section" | "resolved_at" | "questions" | "answered_not_sent" | "last_at" | "unsent" | "guide_unanswered" | "steps_progress" | "run" | "scheduled_running" | "back_from_archive"
>;

/** Something in the thread waits on the person (the `action` rule). */
export function inboxLifecycleNeedsPerson(row: InboxLifecycleFacts): boolean {
  if (row.questions.open > 0 || (row.questions.staged ?? 0) > 0) return true;
  if (row.answered_not_sent || inboxHasUnsent(row.unsent) || row.guide_unanswered === true) return true;
  // A launched agent waiting in its terminal is placed in Stopped on you without a question (inbox-launch.ts).
  return row.section === "stopped" || row.section === "holding" || row.section === "waiting" || row.section === "tagged";
}

function latest(...times: (string | null | undefined)[]): string {
  let out = "";
  for (const time of times) if (time && time > out) out = time;
  return out;
}

/**
 * The thread's state at `now` (ms). `mark` is the entry `inbox/lifecycle.json` holds for it, or null. `stallMs`
 * defaults to `INBOX_STALL_MS`.
 */
export function inboxLifecycleOf(row: InboxLifecycleFacts, mark: Omit<InboxLifecycleEntry, "thread_id"> | null, now: number, stallMs = INBOX_STALL_MS): InboxRowLifecycle {
  const moved = latest(row.last_at, row.steps_progress?.at);
  const kept = mark ? { mark: { ...mark } } : {};
  if (inboxRowArchived(row)) return { state: mark?.state === "rejected" ? "rejected" : "finished", ...kept, moved_at: latest(moved, row.resolved_at) };
  // A finished or rejected mark on a thread that is open again (it came back from the archive) no longer holds.
  const open = mark && (mark.state === "working" || mark.state === "stalled") ? mark : null;
  const movedAt = latest(moved, open?.at);
  const withMark = open ? { mark: { ...open } } : {};
  if (inboxLifecycleNeedsPerson(row)) return { state: "action", ...withMark, moved_at: movedAt };
  if ((row.run !== null && row.run !== undefined) || row.scheduled_running === true) return { state: "working", ...withMark, moved_at: movedAt };
  // A stalled mark stands until the thread moves after it.
  if (open?.state === "stalled" && open.at >= moved) return { state: "stalled", ...withMark, moved_at: movedAt };
  const quietFor = now - Date.parse(movedAt);
  return { state: Number.isFinite(quietFor) && quietFor > stallMs ? "stalled" : "working", ...withMark, moved_at: movedAt };
}

/** A row's state as drawn: the server's `lifecycle`, or (an older Inbox, a linked machine) the one read from its facts. */
export function inboxRowLifecycleState(row: InboxListRow, now: number): InboxLifecycleState {
  return row.lifecycle?.state ?? inboxLifecycleOf(row, null, now).state;
}
