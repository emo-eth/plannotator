/**
 * Plannotator Inbox: the threads the person put in the list's Priority group.
 *
 *   inbox/priority.json   { v: 2, threads: [{ thread_id, at, level, by?, by_person? }], off: [{ thread_id, at }], items?: [InboxPriorityItem] }, 0600, written whole (temp, then rename)
 *
 * `by`: an add an agent made by command, so the window can say who. `by_person`: the person's own; an entry with
 * neither (a file from before it) is a pin whose author is not known.
 *
 * A file outside the store's JSONL, like pins and snoozes: it belongs to the
 * person and the window, and must never enter the event log, which agents'
 * cursors, the phone relay and search read. `threads` are the person's adds,
 * in the person's order: sorted by `level` (0 Urgent to 3 Low), and within a
 * level in the order the person put them; a thread's `rank` is its place in
 * its level. `off` are the threads where the person took an agent's ask out,
 * each with when. A deleted thread leaves the file. `items` are the agents'
 * (the Priority ranking): never drawn as the person's, and ranked under the
 * person's adds.
 *
 * A v1 file (`{ v: 1, threads: [{ thread_id, at }] }`, before levels) reads
 * as every add at the default level (P1), each kept with its time; the store
 * orders them as the list drew them (newest activity first) and writes v2.
 */

import { chmodSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  INBOX_PRIORITY_DEFAULT_LEVEL,
  INBOX_PRIORITY_URGENCIES,
  isInboxId,
  isInboxPriorityLevel,
  type InboxLineBy,
  type InboxPriorityBefore,
  type InboxPriorityEntry,
  type InboxPriorityItem,
  type InboxPriorityItemInput,
  type InboxPriorityLevel,
  type InboxPriorityOff,
  type InboxPriorityPlace,
  type InboxPriorityUrgency,
  type InboxRankedThread,
} from "@plannotator/core/inbox-types";
import { InboxError } from "./schema";

export const INBOX_PRIORITY_FILE = "priority.json";
const VERSION = 2;

export interface InboxPriorityState {
  threads: InboxPriorityEntry[];
  off: InboxPriorityOff[];
  items: InboxPriorityItem[];
}

/** What the file held: the state, and whether it was a v1 file (no levels yet), which the store orders and writes again. */
export interface InboxPriorityRead extends InboxPriorityState {
  v1: boolean;
}

/** send_message's `priority` while the ranking is on (experimental `priority-ranking`). */
export const INBOX_PRIORITY_ITEM_DESCRIPTION =
  "Priority is one ranked list of what waits on the person, across every thread, and the agents keep it together. When what waits in this thread holds up other work, another agent's above all, read the list first (read_thread with `priority_list`): it shows every agent's reasons. Judge where yours sits beside the others from those reasons and what you know about the person, then write it: `why` it matters, how urgent you judge it, what it `blocks` (name each agent it holds up; threads and decisions too, by id or name) and what it is `blocked_by`. When another agent's item now sits wrong, re-rank it too: keep their reasons and add yours. Most messages need none. It leaves by itself once the person answers; send `false` if it stops holding anything up before that. What the person put there themselves comes first and stays theirs.";

/** The level's part of the same field (fork GRO-244): the person's own list, which the ranking puts first. */
export const INBOX_PRIORITY_LEVEL_DESCRIPTION =
  "A number 0 to 3 instead (0 urgent, 1 high, 2 normal, 3 low) puts the thread in the person's own list at that level, only when they said it matters; a level or place it already has stays.";

/** read_thread's `priority_list`. */
export const INBOX_PRIORITY_LIST_DESCRIPTION =
  "`true` reads the Priority list instead, every project and linked computer, in order, each with its agent's reasons, what it blocks and what blocks it: what the person put there, then what agents did, by urgency, how much it blocks, and how long it has waited. One the person put there themselves says so: rank it when you know why it matters.";

/** The guide's line on ranking a thread without a new message. */
export const INBOX_PRIORITY_COMMAND_LINE =
  "`plannotator inbox threads priority <thread> on --why \"…\" --urgency high --blocks \"a; b\"` ranks a thread without a new message, another agent's too (what you leave out stays as they wrote it), and `off` takes it back; `plannotator inbox call read_thread '{\"priority_list\":true}'` reads the list.";

/** On a send that holds up work in a thread nobody ranked. */
export const inboxNotRankedText = (threadId: string): string =>
  `This holds up work and isn't ranked in Priority. Read the list (read_thread with \`priority_list\`: true); if this belongs in it, rank this thread, no new message needed: \`plannotator inbox threads priority ${threadId} on --why "<why it matters>" --urgency "<${INBOX_PRIORITY_URGENCIES.join("|")}>"\`.`;

/** Why an agent's `off` leaves another session's item where it is. */
export const INBOX_PRIORITY_NOT_YOURS = "The item there is another agent's, not yours, so it stays. You can re-rank it instead.";

const isUrgency = (value: unknown): value is InboxPriorityUrgency => (INBOX_PRIORITY_URGENCIES as readonly unknown[]).includes(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();

/** Entries as one line each, blanks and repeats (case aside) dropped. */
export function priorityNames(values: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const name of values.map(oneLine)) if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
  return [...seen.values()];
}

/** An agent's words for an item, checked. */
export function checkPriorityItem(value: unknown): InboxPriorityItemInput {
  const refuse = (why: string) => new InboxError("validation_error", `priority: ${why}`, { field: "priority" });
  if (!value || typeof value !== "object" || Array.isArray(value)) throw refuse("{ why, urgency, blocks, blocked_by }.");
  const { why, urgency, blocks, blocked_by } = value as Record<string, unknown>;
  if (why !== undefined && !isText(why)) throw refuse("why is a sentence.");
  if (urgency !== undefined && !isUrgency(urgency)) throw refuse(`urgency is one of ${INBOX_PRIORITY_URGENCIES.join(", ")}.`);
  if (blocks !== undefined && !isTexts(blocks)) throw refuse("blocks is a list of names or ids.");
  if (blocked_by !== undefined && !isTexts(blocked_by)) throw refuse("blocked_by is a list of names or ids.");
  return {
    ...(why && oneLine(why) ? { why: oneLine(why) } : {}),
    ...(urgency ? { urgency } : {}),
    ...(blocks ? { blocks: priorityNames(blocks) } : {}),
    ...(blocked_by ? { blocked_by: priorityNames(blocked_by) } : {}),
  };
}

/** A computer before the `ranking` mark drops what a re-rank leaves out, so it is sent every field: `was` is its item as it stands. */
export const priorityLeavesOut = (given: InboxPriorityItemInput): boolean => given.why === undefined || given.urgency === undefined || given.blocks === undefined || given.blocked_by === undefined;
export const wholePriorityItem = (given: InboxPriorityItemInput, was: Pick<InboxRankedThread, "why" | "urgency" | "blocks" | "blocked_by"> | null): InboxPriorityItemInput =>
  was && was.why !== null && was.urgency !== null ? { why: was.why, urgency: was.urgency, blocks: was.blocks, blocked_by: was.blocked_by, ...given } : given;

function items(value: unknown): InboxPriorityItem[] {
  if (!Array.isArray(value)) return [];
  const out = new Map<string, InboxPriorityItem>();
  for (const raw of value as (Partial<InboxPriorityItem> | null)[]) {
    if (!raw || !isInboxId("msg", raw.thread_id) || !isText(raw.at) || !isText(raw.why) || !isUrgency(raw.urgency)) continue;
    if (!isTexts(raw.blocks) || !isTexts(raw.blocked_by) || !isTexts(raw.waits)) continue;
    const { thread_id, at, why, urgency, blocks, blocked_by, waits, by, owner } = raw;
    out.set(thread_id, { thread_id, at, why, urgency, blocks, blocked_by, waits, ...(by && typeof by === "object" ? { by } : {}), ...(isText(owner) ? { owner } : {}) });
  }
  return [...out.values()];
}

/** The ranking's order: the person's own first, in their order (level, then place), then urgency, then how much it blocks, then the longest waiting. */
export function compareRanked(a: InboxRankedThread, b: InboxRankedThread): number {
  const urgency = (r: InboxRankedThread) => (r.urgency === null ? INBOX_PRIORITY_URGENCIES.length : INBOX_PRIORITY_URGENCIES.indexOf(r.urgency));
  return (
    Number(b.pinned) - Number(a.pinned) ||
    (a.pinned ? (a.level ?? INBOX_PRIORITY_DEFAULT_LEVEL) - (b.level ?? INBOX_PRIORITY_DEFAULT_LEVEL) || (a.rank ?? 0) - (b.rank ?? 0) : 0) ||
    urgency(a) - urgency(b) || b.blocks.length - a.blocks.length || a.since.localeCompare(b.since) || a.thread_id.localeCompare(b.thread_id)
  );
}

/** A linked computer's ranked row, checked; null when it does not read as one. */
export function readRankedThread(value: unknown): InboxRankedThread | null {
  const r = value as Partial<InboxRankedThread> | null;
  if (!r || typeof r !== "object" || !isInboxId("msg", r.thread_id) || !isText(r.name) || !isText(r.project) || !isText(r.since)) return null;
  if (!isTexts(r.blocks) || !isTexts(r.blocked_by)) return null;
  const { thread_id, name, project, since, blocks, blocked_by, by } = r;
  // An upstream Inbox sends the person's add as `added` alone: it is theirs here too, at the default level.
  const added = isText(r.added) ? r.added : null;
  const pinned = r.pinned === true || added !== null;
  const placed = pinned && isInboxPriorityLevel(r.level) ? { level: r.level, ...(Number.isSafeInteger(r.rank) ? { rank: r.rank } : {}) } : {};
  return { thread_id, name, project, pinned, ...(pinned && (r.by_person === true || r.pinned !== true) ? { by_person: true as const } : {}), ...placed, since, why: isText(r.why) ? r.why : null, urgency: isUrgency(r.urgency) ? r.urgency : null, blocks, blocked_by, ...(by && typeof by === "object" ? { by } : {}), ...(added !== null ? { added } : {}) };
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
    out.push({ thread_id, at, level, ...(by ? { by } : "by_person" in item && item.by_person === true ? { by_person: true as const } : {}) });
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
    return { threads: [], off: [], items: [], v1: false };
  }
  const file = value as { v?: unknown; threads?: unknown; off?: unknown; items?: unknown; added?: unknown } | null;
  if (!file || typeof file !== "object" || (file.v !== 1 && file.v !== VERSION)) return { threads: [], off: [], items: [], v1: false };
  // Upstream's v1 file keeps the person's adds in `added`: they are `threads` here.
  const added = file.v === 1 ? entries(file.added).map(({ thread_id, at, level }) => ({ thread_id, at, level, by_person: true as const })) : [];
  const threads = [...added, ...entries(file.threads).filter((e) => !added.some((a) => a.thread_id === e.thread_id))];
  return { threads: sortedByLevel(threads), off: entries(file.off).map(({ thread_id, at }) => ({ thread_id, at })), items: items(file.items), v1: file.v === 1 };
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
 * moved aside first, so nothing of the person's is lost. Every list empty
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
  if (state.threads.length === 0 && state.off.length === 0 && state.items.length === 0) {
    try {
      unlinkSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    return;
  }
  const threads = state.threads.map(({ thread_id, at, level, by, by_person }) => ({ thread_id, at, level, ...(by ? { by } : by_person ? { by_person } : {}) }));
  const off = state.off.map(({ thread_id, at }) => ({ thread_id, at }));
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ v: VERSION, threads, off, ...(state.items.length > 0 ? { items: state.items } : {}) })}\n`, { mode: 0o600 });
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
  const placed = { ...entry, level: rest[at]!.level };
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
