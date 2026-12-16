/**
 * The Inbox store's record log: what the store keeps on disk, behind one interface.
 *
 * The store (`../store.ts`) holds the rules (picks, Send, idempotency, routing) and the in-memory view; every
 * record it writes or reads back goes through an `InboxLog`. Today's log is per-project append-only JSONL
 * (`jsonl-log.ts`). A second log only has to keep these promises:
 *
 * - `read()` gives back every line still stored (any order; the store sorts by seq) and a floor no new seq
 *   may go under, so a seq is never handed out twice, across a deletion included.
 * - `append()` persists one line for good or throws, in which case the store applies nothing.
 * - A deletion removes the thread's or project's records, keeps `seq` as the floor, and nothing else.
 *
 * Synchronous on purpose: the store is one writer, and a write that is one function call cannot interleave
 * with another request. Files outside the log (blobs, uploads, drafts, pins, snoozes, Decision data's kept
 * lines, the registry) stay files and are not part of it.
 */
import type { InboxCard, InboxLine, InboxProject } from "@plannotator/core/inbox-types";

export interface InboxLogContents {
  /** Every readable line still stored, in any order. Unreadable lines (a torn last line) are left out. */
  lines: InboxLine[];
  /** The highest seq ever handed out that `lines` may no longer show (deleted lines, an older store's decisions); 0 for none. */
  seqFloor: number;
}

/** Settings → Storage: what one project takes on disk. */
export interface InboxLogUsage {
  /** Every byte stored for the project. */
  bytes: number;
  /** The bytes of each stored line that belongs to a thread (messages, questions, annotations, steps, PRs), for the per-thread sizes. */
  lines: { line: InboxLine; bytes: number }[];
}

/**
 * One thread's move between projects, as the store hands it to the log: the thread and its ghost threads
 * (`threadIds`), every message id of them (`messageIds`), the cards whose links are all moved threads (`cardIds`),
 * and the projects the records go from and to (their roots too: a message's `base_path` follows them).
 */
export interface InboxThreadMovePlan {
  threadIds: readonly string[];
  messageIds: ReadonlySet<string>;
  cardIds: readonly string[];
  from: InboxProject;
  to: InboxProject;
}

/** Rehome a freshly read or prepared line. Its relative files still belong to the original folder. */
export function moveLineToProject(line: InboxLine, from: Pick<InboxProject, "root">, to: Pick<InboxProject, "id" | "root">): void {
  if (line.kind === "message") {
    if (!line.record.base_path) line.record.base_path = from.root;
    else if (line.record.base_path === to.root) delete line.record.base_path;
  }
  if ("project_id" in line.record) line.record.project_id = to.id;
}

export interface InboxLog {
  /** Everything stored, read whole at start and after a deletion. */
  read(): InboxLogContents;
  /** Persist one line. `project` is the record's project (null for an initiative, which crosses projects). Throws when not written. */
  append(line: InboxLine, project: InboxProject | null): void;
  /**
   * Move one thread's lines to another project's folder: its messages, questions, annotations, steps, PRs and swarm,
   * and its ghost threads' (all in `plan`), and every line of the cards named there. Each line keeps its `seq` and
   * `at`; only the record's `project_id` is rewritten, and a message's `base_path` follows the folders. A crash
   * partway is finished by the next `read()`, idempotently. The caller reads the log again afterwards.
   */
  moveThread(plan: InboxThreadMovePlan): void;
  /** Whether a new project may not take this folder key: something is already stored under it. */
  keyTaken(key: string): boolean;
  /** A new project: its first line, written whole. */
  createProject(project: InboxProject, line: InboxLine): void;
  /**
   * Remove threads' messages, questions, annotations, steps and PRs, all of one project, in one pass (`messageIds`: the
   * threads' messages); keep `seq` as the floor. What is left is what deleting them one at a time leaves.
   */
  deleteThreads(project: InboxProject, threadIds: ReadonlySet<string>, messageIds: ReadonlySet<string>, seq: number): void;
  /** Remove a project and everything stored for it; keep `seq` as the floor. */
  deleteProject(project: InboxProject, seq: number): void;
  /** Every stored line of one card, in any order: its History. */
  cardLines(project: InboxProject, cardId: string): { seq: number; card: InboxCard }[];
  /** What a project takes on disk. */
  usage(project: InboxProject): InboxLogUsage;
}

/** Builds a store's log for its inbox folder (`<dataDir>/inbox`). */
export type InboxLogFactory = (inboxDir: string) => InboxLog;
