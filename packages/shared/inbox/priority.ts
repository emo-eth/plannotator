/**
 * Plannotator Inbox: the threads the person put in the list's Priority group.
 *
 *   inbox/priority.json   { v: 2, threads: [{ thread_id, at, level, by? }], off: [{ thread_id, at }] }, 0600, written whole (temp, then rename)
 *
 * `by`: an add an agent made by command, so the window can say who.
 *
 * A file outside the store's JSONL, like pins and snoozes: it belongs to the
 * person and the window, and must never enter the event log, which agents'
 * cursors, the phone relay and search read. `threads` are the person's adds,
 * in the person's order: sorted by `level` (0 Urgent to 3 Low), and within a
 * level in the order the person put them; a thread's `rank` is its place in
 * its level. `off` are the threads where the person took an agent's ask out,
 * each with when. A deleted thread leaves the file.
 *
 * A v1 file (`{ v: 1, threads: [{ thread_id, at }] }`, before levels) reads
 * as every add at the default level (P1), each kept with its time; the store
 * orders them as the list drew them (newest activity first) and writes v2.
 */

import { chmodSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  INBOX_PRIORITY_DEFAULT_LEVEL,
  isInboxId,
  isInboxPriorityLevel,
  type InboxLineBy,
  type InboxPriorityBefore,
  type InboxPriorityEntry,
  type InboxPriorityLevel,
  type InboxPriorityOff,
  type InboxPriorityPlace,
} from "@plannotator/core/inbox-types";
import { InboxError } from "./schema";

export const INBOX_PRIORITY_FILE = "priority.json";
const VERSION = 2;

export interface InboxPriorityState {
  threads: InboxPriorityEntry[];
  off: InboxPriorityOff[];
}

/** What the file held: the state, and whether it was a v1 file (no levels yet), which the store orders and writes again. */
export interface InboxPriorityRead extends InboxPriorityState {
  v1: boolean;
}

function fileOf(inboxDirPath: string): string {
  return join(inboxDirPath, INBOX_PRIORITY_FILE);
}

/**
 * The file's entries, in its order: the first entry for each thread, a bad one skipped. `level` is the entry's own,
 * or the default for a v1 entry (or a v2 one with a bad level).
 */
function entries(value: unknown): InboxPriorityEntry[] {
  if (!Array.isArray(value)) return [];
  const out: InboxPriorityEntry[] = [];
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    if (!item || typeof item !== "object" || !("thread_id" in item) || !("at" in item)) continue;
    const { thread_id, at } = item;
    if (!isInboxId("msg", thread_id) || typeof at !== "string" || seen.has(thread_id)) continue;
    seen.add(thread_id);
    const level = "level" in item && isInboxPriorityLevel(item.level) ? item.level : INBOX_PRIORITY_DEFAULT_LEVEL;
    const by = "by" in item && item.by && typeof item.by === "object" && !Array.isArray(item.by) ? (item.by as InboxLineBy) : null;
    out.push({ thread_id, at, level, ...(by ? { by } : {}) });
  }
  return out;
}

/** The person's order: by level, and within a level as listed (a stable sort). */
function sortedByLevel(list: readonly InboxPriorityEntry[]): InboxPriorityEntry[] {
  return [...list].sort((a, b) => a.level - b.level);
}

/** The state on disk. A file that does not parse reads as empty; a bad or repeated entry is skipped. */
export function readInboxPriority(inboxDirPath: string): InboxPriorityRead {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(fileOf(inboxDirPath), "utf8"));
  } catch {
    return { threads: [], off: [], v1: false };
  }
  const file = value as { v?: unknown; threads?: unknown; off?: unknown } | null;
  if (!file || typeof file !== "object" || (file.v !== 1 && file.v !== VERSION)) return { threads: [], off: [], v1: false };
  return { threads: sortedByLevel(entries(file.threads)), off: entries(file.off).map(({ thread_id, at }) => ({ thread_id, at })), v1: file.v === 1 };
}

/**
 * What priority.json holds before a write: nothing, a file this Plannotator
 * reads (v1 or v2), a file it cannot read, or a newer version's file.
 * readInboxPriority reads the last two as empty, so a write must never simply
 * replace them.
 */
function fileState(inboxDirPath: string): "missing" | "ok" | "bad" | "newer" {
  let raw: string;
  try {
    raw = readFileSync(fileOf(inboxDirPath), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "bad";
  }
  try {
    const file = JSON.parse(raw) as { v?: unknown } | null;
    if (!file || typeof file !== "object" || Array.isArray(file)) return "bad";
    if (typeof file.v === "number" && file.v > VERSION) return "newer";
    return file.v === 1 || file.v === VERSION ? "ok" : "bad";
  } catch {
    return "bad";
  }
}

/**
 * Write the state whole (temp, then rename), 0600. A newer version's file is
 * refused (`priority_newer`), never replaced; a file that cannot be read is
 * moved aside first, so nothing of the person's is lost. Both lists empty
 * removes the file.
 */
export function writeInboxPriority(inboxDirPath: string, state: InboxPriorityState): void {
  const path = fileOf(inboxDirPath);
  const was = fileState(inboxDirPath);
  if (was === "newer") throw new InboxError("priority_newer", "A newer Plannotator keeps your Priority here: update this one to change it.");
  if (was === "bad") {
    try {
      renameSync(path, `${path}.unreadable-${Date.now()}`);
    } catch {
      // Gone already, or not movable: the write below says which.
    }
  }
  if (state.threads.length === 0 && state.off.length === 0) {
    try {
      unlinkSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    return;
  }
  const threads = state.threads.map(({ thread_id, at, level, by }) => ({ thread_id, at, level, ...(by ? { by } : {}) }));
  const off = state.off.map(({ thread_id, at }) => ({ thread_id, at }));
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ v: VERSION, threads, off })}\n`, { mode: 0o600 });
  // `mode` applies only when the file is created: a temp file a crash left keeps its old mode.
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

/** A thread's place in its level (0 first), or null when it is not in Priority. */
export function priorityRank(threads: readonly InboxPriorityEntry[], threadId: string): number | null {
  const entry = threads.find((e) => e.thread_id === threadId);
  return entry ? threads.filter((e) => e.level === entry.level).indexOf(entry) : null;
}

/**
 * The adds with `entry` put at `rank` in its level (clamped; null: last), the
 * thread's earlier entry gone. Keeps the list sorted by level.
 */
export function putPriority(threads: readonly InboxPriorityEntry[], entry: InboxPriorityEntry, rank: number | null): InboxPriorityEntry[] {
  const rest = threads.filter((e) => e.thread_id !== entry.thread_id);
  const first = rest.findIndex((e) => e.level >= entry.level);
  const start = first < 0 ? rest.length : first;
  const after = rest.findIndex((e) => e.level > entry.level);
  const end = after < 0 ? rest.length : after;
  const at = rank === null ? end : Math.min(start + Math.max(0, rank), end);
  return [...rest.slice(0, at), entry, ...rest.slice(at)];
}

/**
 * The adds with `entry` put just before or just after another thread in
 * Priority (`place`), at that thread's level. Null when the other thread is
 * not in Priority, or is the thread itself.
 */
export function movePriorityEntry(threads: readonly InboxPriorityEntry[], entry: Omit<InboxPriorityEntry, "level">, place: InboxPriorityPlace): InboxPriorityEntry[] | null {
  const otherId = "before" in place ? place.before : place.after;
  if (otherId === entry.thread_id) return null;
  const rest = threads.filter((e) => e.thread_id !== entry.thread_id);
  const at = rest.findIndex((e) => e.thread_id === otherId);
  if (at < 0) return null;
  const placed = { thread_id: entry.thread_id, at: entry.at, level: rest[at]!.level };
  const index = "before" in place ? at : at + 1;
  return [...rest.slice(0, index), placed, ...rest.slice(index)];
}

/** The checks on a level: 0 to 3. */
export function checkInboxPriorityLevel(value: unknown): InboxPriorityLevel {
  if (!isInboxPriorityLevel(value)) throw new InboxError("validation_error", "level: 0, 1, 2 or 3.", { field: "level" });
  return value;
}

/** The checks on a place: `{ before }` or `{ after }`, a thread id. */
export function checkInboxPriorityPlace(value: unknown): InboxPriorityPlace {
  const place = value as { before?: unknown; after?: unknown } | null;
  if (place && typeof place === "object" && !Array.isArray(place)) {
    const keys = Object.keys(place);
    if (keys.length === 1 && keys[0] === "before" && isInboxId("msg", place.before)) return { before: place.before };
    if (keys.length === 1 && keys[0] === "after" && isInboxId("msg", place.after)) return { after: place.after };
  }
  throw new InboxError("validation_error", "place: { before } or { after }, a thread id.", { field: "place" });
}

/**
 * The checks on an Undo's `restore`: `{ at, off_at }`, each an ISO time or
 * null, with the add's `level` and `rank` when the write that answered it
 * kept levels (absent or null: the thread's own, or the default level, last).
 */
export function checkInboxPriorityRestore(value: unknown): InboxPriorityBefore {
  const restore = value as { at?: unknown; off_at?: unknown; level?: unknown; rank?: unknown } | null;
  const time = (v: unknown) => v === null || (typeof v === "string" && v.length <= 64 && !Number.isNaN(Date.parse(v)));
  const ok =
    restore &&
    typeof restore === "object" &&
    !Array.isArray(restore) &&
    time(restore.at) &&
    time(restore.off_at) &&
    (restore.level === undefined || restore.level === null || isInboxPriorityLevel(restore.level)) &&
    (restore.rank === undefined || restore.rank === null || (Number.isSafeInteger(restore.rank) && (restore.rank as number) >= 0));
  if (!ok) throw new InboxError("validation_error", "restore: { at, off_at }, each an ISO time or null, with an optional level (0 to 3) and rank.", { field: "restore" });
  return { at: restore.at as string | null, off_at: restore.off_at as string | null, level: (restore.level as InboxPriorityLevel | null | undefined) ?? null, rank: (restore.rank as number | null | undefined) ?? null };
}
