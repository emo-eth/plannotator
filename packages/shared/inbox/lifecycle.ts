/**
 * Plannotator Inbox: the lifecycle marks someone set on threads (GRO-509; the states themselves are core
 * inbox-lifecycle.ts).
 *
 *   inbox/lifecycle.json   { v: 1, threads: [{ thread_id, state, at, by, note? }] }, 0600, written whole (temp, then rename)
 *
 * A file outside the store's JSONL, like priority and pins: a mark belongs to the person (or the agent that set it)
 * and must never enter the event log, which agents' cursors, the phone relay and search read. A thread with no entry
 * is not marked: an archived one reads as finished, an open one by its facts and the clock. A deleted thread leaves
 * the file. No file at all (every Inbox before this) is no marks, and nothing is written for it.
 */

import { chmodSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INBOX_LIFECYCLE_NOTE_MAX, isInboxLifecycleMark, type InboxLifecycleEntry } from "@plannotator/core/inbox-lifecycle";
import { isInboxId } from "@plannotator/core/inbox-types";
import { InboxError } from "./schema";

export const INBOX_LIFECYCLE_FILE = "lifecycle.json";
const VERSION = 1;

function fileOf(inboxDirPath: string): string {
  return join(inboxDirPath, INBOX_LIFECYCLE_FILE);
}

/** A note as kept: trimmed and cut to the limit; none when nothing is left. */
export function lifecycleNote(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const note = value.trim().slice(0, INBOX_LIFECYCLE_NOTE_MAX).trim();
  return note === "" ? undefined : note;
}

/** The file's entries, in its order: the first for each thread, a bad one skipped. */
function entries(value: unknown): InboxLifecycleEntry[] {
  if (!Array.isArray(value)) return [];
  const out: InboxLifecycleEntry[] = [];
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    if (!item || typeof item !== "object") continue;
    const { thread_id, state, at, by, note } = item as Record<string, unknown>;
    if (!isInboxId("msg", thread_id) || !isInboxLifecycleMark(state) || typeof at !== "string" || (by !== "person" && by !== "agent") || seen.has(thread_id)) continue;
    seen.add(thread_id);
    const kept = lifecycleNote(note);
    out.push({ thread_id, state, at, by, ...(kept === undefined ? {} : { note: kept }) });
  }
  return out;
}

/** The marks on disk. A file that is missing, does not parse or is of another version reads as none; a bad or repeated entry is skipped. */
export function readInboxLifecycle(inboxDirPath: string): InboxLifecycleEntry[] {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(fileOf(inboxDirPath), "utf8"));
  } catch {
    return [];
  }
  const file = value as { v?: unknown; threads?: unknown } | null;
  if (!file || typeof file !== "object" || file.v !== VERSION) return [];
  return entries(file.threads);
}

/**
 * What lifecycle.json holds before a write: nothing, a file this Plannotator reads, a file it cannot read, or a
 * newer version's file. readInboxLifecycle reads the last two as empty, so a write must never simply replace them.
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
    return file.v === VERSION ? "ok" : "bad";
  } catch {
    return "bad";
  }
}

/**
 * Write the marks whole (temp, then rename), 0600. A newer version's file is refused (`lifecycle_newer`), never
 * replaced; a file that cannot be read is moved aside first, so nothing of the person's is lost. No marks removes the
 * file.
 */
export function writeInboxLifecycle(inboxDirPath: string, threads: readonly InboxLifecycleEntry[]): void {
  const path = fileOf(inboxDirPath);
  const was = fileState(inboxDirPath);
  if (was === "newer") throw new InboxError("lifecycle_newer", "A newer Plannotator keeps your thread states here: update this one to change them.");
  if (was === "bad") {
    try {
      renameSync(path, `${path}.unreadable-${Date.now()}`);
    } catch {
      // Gone already, or not movable: the write below says which.
    }
  }
  if (threads.length === 0) {
    try {
      unlinkSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    return;
  }
  const list = threads.map(({ thread_id, state, at, by, note }) => ({ thread_id, state, at, by, ...(note === undefined ? {} : { note }) }));
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ v: VERSION, threads: list })}\n`, { mode: 0o600 });
  // `mode` applies only when the file is created: a temp file a crash left keeps its old mode.
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

/**
 * The checks on an Undo's `restore`: `{ mark, archived }`, `mark` null or a mark as a write answered it
 * (`{ state, at, by, note? }`), `archived` a boolean.
 */
export function checkInboxLifecycleRestore(value: unknown): { mark: Omit<InboxLifecycleEntry, "thread_id"> | null; archived: boolean } {
  const restore = value as { mark?: unknown; archived?: unknown } | null;
  const fail = () => new InboxError("validation_error", "restore: { mark, archived }: mark null or { state, at, by, note? }, archived a boolean.", { field: "restore" });
  if (!restore || typeof restore !== "object" || Array.isArray(restore) || typeof restore.archived !== "boolean" || restore.mark === undefined) throw fail();
  if (restore.mark === null) return { mark: null, archived: restore.archived };
  const mark = restore.mark as { state?: unknown; at?: unknown; by?: unknown; note?: unknown };
  const ok = typeof mark === "object" && !Array.isArray(mark) && isInboxLifecycleMark(mark.state) && typeof mark.at === "string" && mark.at.length <= 64 && !Number.isNaN(Date.parse(mark.at)) && (mark.by === "person" || mark.by === "agent");
  if (!ok) throw fail();
  const note = lifecycleNote(mark.note);
  return { mark: { state: mark.state as InboxLifecycleEntry["state"], at: new Date(mark.at as string).toISOString(), by: mark.by as "person" | "agent", ...(note === undefined ? {} : { note }) }, archived: restore.archived };
}
