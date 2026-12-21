/**
 * Today's record log: per-project append-only JSONL under `<dataDir>/inbox/` (the layout is in `../schema.ts`).
 *
 * Every change appends ONE line, a full snapshot of the record, in a single append-mode write. A line that
 * does not parse is skipped on read (a torn last line after a crash); before the first append to a file whose
 * last line is torn, a newline is appended first so the fragment stays its own unreadable line and the new
 * line stays whole. A deletion rewrites the project's files (temp file, then rename) and keeps the
 * highest seq in `seq.json`, so an agent's cursor already past it never sees that number again. Files are read a
 * chunk at a time, never whole.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { InboxCard, InboxLine, InboxProject } from "@plannotator/core/inbox-types";
import {
  ANNOTATIONS_FILE,
  ARTIFACT_MARKS_FILE,
  CARDS_FILE,
  INBOX_PROJECTS_DIR,
  INITIATIVES_FILE,
  LEGACY_DECISIONS_FILE,
  MESSAGES_FILE,
  parseInboxLine,
  PROJECT_FILE,
  PULLS_FILE,
  QUESTIONS_FILE,
  SCHEDULED_FILE,
  SEQ_FLOOR_FILE,
  STEPS_FILE,
  SWARM_FILE,
} from "../schema";
import type { InboxLinePlace, InboxLog, InboxLogLine, InboxThreadMovePlan } from "./log";

const FILE_OF: Record<InboxLine["kind"], string> = {
  project: PROJECT_FILE,
  message: MESSAGES_FILE,
  question: QUESTIONS_FILE,
  annotation: ANNOTATIONS_FILE,
  card: CARDS_FILE,
  steps: STEPS_FILE,
  thread_pull: PULLS_FILE,
  initiative: INITIATIVES_FILE,
  scheduled: SCHEDULED_FILE,
  swarm: SWARM_FILE,
  artifact_mark: ARTIFACT_MARKS_FILE,
};

/** Files an older Inbox never reads: after a line there, `seq.json` keeps that Inbox from handing out its seq again. */
const FLOORED: ReadonlySet<InboxLine["kind"]> = new Set(["card", "steps", "thread_pull", "initiative", "scheduled", "swarm", "artifact_mark"]);

/** Every project file the store reads, in the order it always read them (swarm last: a thread's swarm follows its messages). */
const PROJECT_FILES = [PROJECT_FILE, MESSAGES_FILE, QUESTIONS_FILE, ANNOTATIONS_FILE, CARDS_FILE, STEPS_FILE, PULLS_FILE, SWARM_FILE, ARTIFACT_MARKS_FILE];

/** The project files a move rewrites: everything that carries a record's own project, never a project line. */
const MOVED_FILES = [MESSAGES_FILE, QUESTIONS_FILE, ANNOTATIONS_FILE, CARDS_FILE, STEPS_FILE, PULLS_FILE, SWARM_FILE];

/** Where a move in progress is kept until its last file is written: a crash is finished by the next read. */
export const INBOX_THREAD_MOVE_FILE = "thread-move.json";

/**
 * A move's journal, written whole before any record is touched: the folders (keys, ids and roots) and the ids whose
 * lines go. The ids name the lines at finish time; a line already in the target is not written again.
 */
export interface InboxThreadMoveJournal {
  from: { key: string; id: string; root: string };
  to: { key: string; id: string; root: string };
  threads: string[];
  messages: string[];
  cards: string[];
}

/** Settings → Storage counts these files; the thread ones line by line. */
const USAGE_FILES = [PROJECT_FILE, MESSAGES_FILE, QUESTIONS_FILE, LEGACY_DECISIONS_FILE, ANNOTATIONS_FILE, CARDS_FILE, STEPS_FILE, PULLS_FILE];
const USAGE_THREAD_FILES: ReadonlySet<string> = new Set([MESSAGES_FILE, QUESTIONS_FILE, ANNOTATIONS_FILE, STEPS_FILE, PULLS_FILE]);

/** What a replay's open files may hold in read buffers together; each file reads between the bounds below at a time. */
const REPLAY_READ_BUDGET = 32 * 1024 * 1024;
const MIN_READ = 64 * 1024;
const MAX_READ = 4 * 1024 * 1024;

export interface JsonlInboxLogOptions {
  /** Bytes read from a file at a time (tests read a few bytes at a time to cross every line boundary). */
  readBytes?: number;
}

export function jsonlInboxLog(dir: string, options: JsonlInboxLogOptions = {}): InboxLog {
  return new JsonlInboxLog(dir, options.readBytes);
}

/** One file in a replay's merge: its next readable line. */
interface Head {
  path: string;
  order: number;
  lines: FileLines;
  line: InboxLine;
  place: InboxLinePlace;
}

class JsonlInboxLog implements InboxLog {
  /** Files whose last line is torn: the next append starts on a fresh line. */
  private readonly tornFiles = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly readBytes?: number,
  ) {}

  seqFloor(): number {
    // A move that did not finish (a crash, a failed write) is completed here, before the store reads a line: its
    // journal says which lines go, and a line already in the target is not written again.
    const moving = this.readThreadMove();
    if (moving) this.finishThreadMove(moving);
    let floor = this.readSeqFloor();
    // Decisions were removed (2026-10): an older store's decisions.jsonl is left on disk and never applied, but its
    // seqs still count, so a seq is never handed out twice.
    for (const folder of this.projectFolders()) floor = Math.max(floor, legacySeqFloor(join(folder, LEGACY_DECISIONS_FILE), this.readBytes ?? MAX_READ));
    return floor;
  }

  /**
   * Each file is in seq order (lines are appended as seqs are handed out), so a merge of the files by seq is the
   * sort, one line at a time. Equal seqs go in the order the files are listed, as the stable sort put them.
   */
  replay(apply: (line: InboxLine, place: InboxLinePlace) => void, options: { sort?: boolean } = {}): boolean {
    this.tornFiles.clear();
    const files = this.storeFiles();
    if (options.sort) {
      const lines: { line: InboxLine; place: InboxLinePlace }[] = [];
      for (const path of files) {
        const reader = FileLines.open(path, this.readBytes ?? MAX_READ);
        if (!reader) continue;
        for (let raw = reader.next(); raw; raw = reader.next()) {
          const line = parseInboxLine(raw.toString("utf8"));
          if (line) lines.push({ line, place: { file: path, offset: reader.at, length: raw.length } });
        }
        if (reader.torn) this.tornFiles.add(path);
      }
      lines.sort((a, b) => a.line.seq - b.line.seq);
      for (const { line, place } of lines) apply(line, place);
      return true;
    }
    const readBytes = this.readBytes ?? Math.min(MAX_READ, Math.max(MIN_READ, Math.floor(REPLAY_READ_BUDGET / Math.max(1, files.length))));
    const heap: Head[] = [];
    files.forEach((path, order) => {
      const lines = FileLines.open(path, readBytes);
      if (!lines) return;
      const head = { path, order, lines, line: null as unknown as InboxLine, place: null as unknown as InboxLinePlace };
      if (this.advance(head)) heap.push(head);
    });
    const before = (a: Head, b: Head) => a.line.seq < b.line.seq || (a.line.seq === b.line.seq && a.order < b.order);
    const down = (from: number) => {
      for (let i = from; ; ) {
        const l = 2 * i + 1;
        let m = i;
        if (l < heap.length && before(heap[l]!, heap[m]!)) m = l;
        if (l + 1 < heap.length && before(heap[l + 1]!, heap[m]!)) m = l + 1;
        if (m === i) return;
        [heap[i], heap[m]] = [heap[m]!, heap[i]!];
        i = m;
      }
    };
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) down(i);
    while (heap.length > 0) {
      const head = heap[0]!;
      const line = head.line;
      apply(line, head.place);
      if (!this.advance(head)) {
        heap[0] = heap[heap.length - 1]!;
        heap.pop();
      } else if (head.line.seq < line.seq) return false;
      down(0);
    }
    return true;
  }

  /** The file's next readable line into `head`; false at its end (a torn last line noted). */
  private advance(head: Head): boolean {
    for (let raw = head.lines.next(); raw; raw = head.lines.next()) {
      const line = parseInboxLine(raw.toString("utf8"));
      if (!line) continue;
      head.line = line;
      head.place = { file: head.path, offset: head.lines.at, length: raw.length };
      return true;
    }
    if (head.lines.torn) this.tornFiles.add(head.path);
    return false;
  }

  /** Every store file in the order the store always read them: initiatives, routines, then each project's. */
  private storeFiles(): string[] {
    const files = [join(this.dir, INITIATIVES_FILE), join(this.dir, SCHEDULED_FILE)];
    for (const folder of this.projectFolders()) for (const name of PROJECT_FILES) files.push(join(folder, name));
    return files;
  }

  private projectFolders(): string[] {
    const projectsDir = join(this.dir, INBOX_PROJECTS_DIR);
    if (!existsSync(projectsDir)) return [];
    return readdirSync(projectsDir).map((key) => join(projectsDir, key));
  }

  append(line: InboxLine, project: InboxProject | null): InboxLinePlace {
    const file = line.kind === "initiative" || line.kind === "scheduled" || !project ? join(this.dir, FILE_OF[line.kind]) : join(this.folder(project), FILE_OF[line.kind]);
    const place = this.appendLine(file, line);
    if (!FLOORED.has(line.kind)) return place;
    try {
      this.keepSeqFloor(line.seq);
    } catch {
      // Best effort: the line is written; only a downgrade would read the floor.
    }
    return place;
  }

  /**
   * Move one thread's records to another project's folder (`.moveThread` in `log.ts`): the journal first, then the
   * target's lines, then the source without them. Every line keeps its `seq` and `at`, so nothing a reader counts as
   * new appears except the record's `project_id` (and a message's `base_path`, which keeps its files resolving).
   */
  moveThread(plan: InboxThreadMovePlan): void {
    // A journal already here is a move that did not finish (a failed write, or a store that has not read since): finish
    // it first, or writing this one over it would leave its thread split between folders for good.
    const pending = this.readThreadMove();
    if (pending) this.finishThreadMove(pending);
    const journal: InboxThreadMoveJournal = {
      from: { key: plan.from.key, id: plan.from.id, root: plan.from.root },
      to: { key: plan.to.key, id: plan.to.id, root: plan.to.root },
      threads: [...plan.threadIds],
      messages: [...plan.messageIds],
      cards: [...plan.cardIds],
    };
    const path = join(this.dir, INBOX_THREAD_MOVE_FILE);
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(journal)}\n`, { mode: 0o600 });
    renameSync(temp, path);
    this.finishThreadMove(journal);
  }

  keyTaken(key: string): boolean {
    return existsSync(join(this.dir, INBOX_PROJECTS_DIR, key));
  }

  createProject(project: InboxProject, line: InboxLine): InboxLinePlace {
    const folder = this.folder(project);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // The first line, written whole: temp file then rename (a rename appends later lines through append()).
    const path = join(folder, PROJECT_FILE);
    const temp = `${path}.${process.pid}.tmp`;
    const text = JSON.stringify(line);
    writeFileSync(temp, `${text}\n`, { mode: 0o600 });
    renameSync(temp, path);
    return { file: path, offset: 0, length: Buffer.byteLength(text) };
  }

  /** Every thread of the batch in one pass per file, read and written a chunk at a time: the same lines go as deleting them one at a time. */
  deleteThreads(project: InboxProject, threadIds: ReadonlySet<string>, messageIds: ReadonlySet<string>, seq: number): void {
    this.keepSeqFloor(seq);
    const folder = this.folder(project);
    const kept = (line: InboxLine): boolean => {
      if (line.kind === "message") return !threadIds.has(line.record.thread_id);
      if (line.kind === "question") return !messageIds.has(line.record.message_id);
      if (line.kind === "annotation") return !threadIds.has(line.record.thread_id);
      if (line.kind === "steps") return !threadIds.has(line.record.thread_id);
      if (line.kind === "thread_pull") return !threadIds.has(line.record.thread_id);
      if (line.kind === "swarm") return !threadIds.has(line.record.thread_id);
      if (line.kind === "artifact_mark") return !threadIds.has(line.record.thread_id);
      return true;
    };
    for (const name of [MESSAGES_FILE, QUESTIONS_FILE, ANNOTATIONS_FILE, STEPS_FILE, PULLS_FILE, SWARM_FILE, ARTIFACT_MARKS_FILE]) {
      const path = join(folder, name);
      const reader = FileLines.open(path, this.readBytes ?? MAX_READ);
      if (!reader) continue;
      const temp = `${path}.${process.pid}.tmp`;
      const out = new FileWriter(temp);
      try {
        for (let raw = reader.next(); raw; raw = reader.next()) {
          const line = parseInboxLine(raw.toString("utf8"));
          if (line && kept(line)) out.line(raw);
        }
        out.close();
      } catch (error) {
        out.abandon();
        throw error;
      }
      renameSync(temp, path);
    }
  }

  /** A project's mark lines rewritten whole (temp file, then rename): only the newest per id, each with its own seq. */
  compactArtifactMarks(project: InboxProject, lines: readonly InboxLine[]): void {
    const path = join(this.folder(project), ARTIFACT_MARKS_FILE);
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
    renameSync(temp, path);
    this.tornFiles.delete(path);
  }

  deleteProject(project: InboxProject, seq: number): void {
    this.keepSeqFloor(seq);
    rmSync(this.folder(project), { recursive: true, force: true });
  }

  cardLines(project: InboxProject, cardId: string): { seq: number; card: InboxCard }[] {
    const lines: { seq: number; card: InboxCard }[] = [];
    // No file to read (removed under us): the card as it stands is all there is.
    const reader = FileLines.open(join(this.folder(project), CARDS_FILE), this.readBytes ?? MAX_READ);
    if (!reader) return lines;
    for (let raw = reader.next(); raw; raw = reader.next()) {
      const head = headOf(raw);
      if (head && (head.kind !== "card" || head.id !== cardId)) continue;
      const line = parseInboxLine(raw.toString("utf8"));
      if (line?.kind === "card" && line.record.id === cardId) lines.push({ seq: line.seq, card: line.record });
    }
    return lines;
  }

  /** Byte counts from the file sizes and each thread line's length; a record is parsed only when its line does not start the usual way. */
  usage(project: InboxProject, onLine: (line: InboxLogLine) => void): number {
    const folder = this.folder(project);
    let bytes = 0;
    for (const name of USAGE_FILES) {
      const path = join(folder, name);
      // The project line, an older store's decisions file and the cards count for the project, not a thread.
      if (!USAGE_THREAD_FILES.has(name)) {
        try {
          bytes += statSync(path).size;
        } catch {
          // Not there: nothing stored.
        }
        continue;
      }
      const reader = FileLines.open(path, this.readBytes ?? MAX_READ);
      if (!reader) continue;
      bytes += reader.size;
      for (let raw = reader.next(); raw; raw = reader.next()) {
        const head = headOf(raw) ?? parseInboxLine(raw.toString("utf8"));
        if (head) onLine({ kind: head.kind, id: head.id, bytes: raw.length + 1 });
      }
    }
    return bytes;
  }

  private folder(project: InboxProject): string {
    return join(this.dir, INBOX_PROJECTS_DIR, project.key);
  }

  /** One line appended at `file`, where it lands returned: a torn last line gets a newline first, and a failed write notes it. */
  private appendLine(file: string, line: InboxLine): InboxLinePlace {
    const prefix = this.tornFiles.has(file) ? "\n" : "";
    const text = JSON.stringify(line);
    const place = { file, offset: fileSize(file) + prefix.length, length: Buffer.byteLength(text) };
    try {
      appendFileSync(file, `${prefix}${text}\n`, { mode: 0o600 });
    } catch (error) {
      // A failed append may have left part of the line (disk full): the next
      // append starts on a fresh line so it cannot be glued to the fragment.
      this.tornFiles.add(file);
      throw error;
    }
    this.tornFiles.delete(file);
    return place;
  }

  private readThreadMove(): InboxThreadMoveJournal | null {
    const text = readIfThere(join(this.dir, INBOX_THREAD_MOVE_FILE));
    return text === null ? null : parseThreadMoveJournal(text);
  }

  /**
   * Finish a journalled move: the target first, skipping a line it already has (the crash was after that append), then
   * the source rewritten whole without the moved lines (temp file, then rename), then the journal goes. Running it
   * again after a crash at any point writes each line once.
   */
  private finishThreadMove(journal: InboxThreadMoveJournal): void {
    const journalPath = join(this.dir, INBOX_THREAD_MOVE_FILE);
    if (journal.from.key === journal.to.key) {
      rmSync(journalPath, { force: true });
      return;
    }
    const fromDir = join(this.dir, INBOX_PROJECTS_DIR, journal.from.key);
    const toDir = join(this.dir, INBOX_PROJECTS_DIR, journal.to.key);
    mkdirSync(toDir, { recursive: true, mode: 0o700 });
    const threads = new Set(journal.threads);
    const messages = new Set(journal.messages);
    const cards = new Set(journal.cards);
    for (const name of MOVED_FILES) {
      const source = join(fromDir, name);
      // Already rewritten (or never written): nothing left to move in this file. Any other failure throws, so the
      // journal stays and the next read tries again, rather than finishing a move with this file left behind.
      const text = readIfThere(source);
      if (text === null) continue;
      if (text.length > 0 && !text.endsWith("\n")) this.tornFiles.add(source);
      const kept: string[] = [];
      const moved: InboxLine[] = [];
      for (const raw of text.split("\n")) {
        const line = parseInboxLine(raw);
        if (!line) continue;
        if (isMovedLine(line, threads, messages, cards)) moved.push(movedLine(line, journal));
        else kept.push(raw);
      }
      if (moved.length === 0) continue;
      const target = join(toDir, name);
      const known = this.lineKeys(target);
      for (const line of moved.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))) {
        const key = lineKey(line);
        if (known.has(key)) continue;
        this.appendLine(target, line);
        known.add(key);
      }
      const temp = `${source}.${process.pid}.tmp`;
      writeFileSync(temp, kept.length > 0 ? `${kept.join("\n")}\n` : "", { mode: 0o600 });
      renameSync(temp, source);
      this.tornFiles.delete(source);
    }
    rmSync(journalPath, { force: true });
  }

  /** The `(kind, id, seq)` of every line a file holds, so a retried move writes none of them twice. */
  private lineKeys(path: string): Set<string> {
    // A target file that is not there holds no lines. An unreadable one is not "empty": reading on would append
    // lines it already has (a retried move), so it throws and the journal waits for the next read.
    const text = readIfThere(path);
    if (text === null) return new Set();
    if (text.length > 0 && !text.endsWith("\n")) this.tornFiles.add(path);
    const keys = new Set<string>();
    for (const raw of text.split("\n")) {
      const line = parseInboxLine(raw);
      if (line) keys.add(lineKey(line));
    }
    return keys;
  }

  /** Keep the highest seq across a deletion: the lines removed may hold it. */
  private keepSeqFloor(seq: number): void {
    const path = join(this.dir, SEQ_FLOOR_FILE);
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ seq })}\n`, { mode: 0o600 });
    renameSync(temp, path);
  }

  private readSeqFloor(): number {
    try {
      const value = JSON.parse(readFileSync(join(this.dir, SEQ_FLOOR_FILE), "utf8")) as { seq?: unknown };
      return typeof value.seq === "number" && Number.isSafeInteger(value.seq) && value.seq > 0 ? value.seq : 0;
    } catch {
      return 0;
    }
  }
}

/** A file's text, or null when it is not there. Any other read failure throws: a move must not finish blind. */
function readIfThere(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * A journal's own line, or null when the file is not one this reader can use
 * (not JSON, a side without key/id/root, a list that is not strings).
 */
function parseThreadMoveJournal(text: string): InboxThreadMoveJournal | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const journal = value as Record<string, unknown>;
  const side = (given: unknown) => {
    if (!given || typeof given !== "object") return null;
    const s = given as Record<string, unknown>;
    return typeof s.key === "string" && typeof s.id === "string" && typeof s.root === "string" ? { key: s.key, id: s.id, root: s.root } : null;
  };
  const list = (given: unknown): string[] | null => (Array.isArray(given) && given.every((entry) => typeof entry === "string") ? (given as string[]) : null);
  const from = side(journal.from);
  const to = side(journal.to);
  const threads = list(journal.threads);
  const messages = list(journal.messages);
  const cards = list(journal.cards);
  return from && to && threads && messages && cards ? { from, to, threads, messages, cards } : null;
}

/** One line's identity in the log: a retried move tells what it already wrote by these three. */
function lineKey(line: InboxLine): string {
  return `${line.kind}\0${line.id}\0${line.seq}`;
}

/** Whether a line belongs to the thread being moved (or a card whose links all moved). */
function isMovedLine(line: InboxLine, threads: ReadonlySet<string>, messages: ReadonlySet<string>, cards: ReadonlySet<string>): boolean {
  switch (line.kind) {
    case "message":
      return threads.has(line.record.thread_id);
    case "question":
      return messages.has(line.record.message_id);
    case "annotation":
    case "steps":
    case "thread_pull":
    case "swarm":
      return threads.has(line.record.thread_id);
    case "card":
      return cards.has(line.record.id);
    default:
      return false;
  }
}

/**
 * A line as the target folder keeps it: its `project_id` is the target's, and a message's `base_path` follows the
 * folders (unset, it becomes the source's root so its files keep resolving; equal to the target's root it goes, so
 * moving back gives back the line as it was).
 */
function movedLine(line: InboxLine, journal: InboxThreadMoveJournal): InboxLine {
  switch (line.kind) {
    case "message": {
      const record = { ...line.record, project_id: journal.to.id };
      if (!record.base_path) record.base_path = journal.from.root;
      else if (record.base_path === journal.to.root) delete record.base_path;
      return { ...line, record };
    }
    case "question":
      return { ...line, record: { ...line.record, project_id: journal.to.id } };
    case "annotation":
      return { ...line, record: { ...line.record, project_id: journal.to.id } };
    case "card":
      return { ...line, record: { ...line.record, project_id: journal.to.id } };
    case "steps":
      return { ...line, record: { ...line.record, project_id: journal.to.id } };
    case "thread_pull":
      return { ...line, record: { ...line.record, project_id: journal.to.id } };
    case "swarm":
      return { ...line, record: { ...line.record, project_id: journal.to.id } };
    default:
      return line;
  }
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * The highest seq in an older store's decisions.jsonl (Decisions were removed
 * in 2026-10; the file is kept on disk and its records are never read), or 0.
 * Read leniently: only each line's `seq` counts.
 */
function legacySeqFloor(path: string, readBytes: number): number {
  const reader = FileLines.open(path, readBytes);
  if (!reader) return 0;
  let high = 0;
  for (let raw = reader.next(); raw; raw = reader.next()) {
    const text = raw.toString("utf8");
    if (!text.trim()) continue;
    try {
      const seq = (JSON.parse(text) as { seq?: unknown }).seq;
      if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > high) high = seq;
    } catch {
      // A torn line: skipped, as the store skips one.
    }
  }
  return high;
}

/**
 * A line's kind and id from its first bytes, when it starts as the store writes every line
 * (`{"v":…,"seq":…,"at":"…","kind":"…","id":"…","record":{`) and ends whole; null otherwise, and the caller parses it.
 */
const LINE_HEAD = /^\{"v":\d+,"seq":[1-9]\d*,"at":"[^"\\]*","kind":"([a-z_]+)","id":"([\x21\x23-\x5b\x5d-\x7e]+)","record":\{/;
function headOf(raw: Buffer): { kind: InboxLine["kind"]; id: string } | null {
  if (raw[raw.length - 1] !== 0x7d) return null;
  const match = LINE_HEAD.exec(raw.toString("latin1", 0, Math.min(raw.length, 512)));
  return match ? { kind: match[1] as InboxLine["kind"], id: match[2]! } : null;
}

/**
 * A file's lines, read `readBytes` at a time into one buffer that grows only for a line longer than it: never the
 * whole file at once. Opened for each read, so a replay over every project's files holds no descriptors.
 */
class FileLines {
  /** The file did not end with a newline: its last line is torn. */
  torn = false;
  /** Where in the file the line `next` gave last starts. */
  at = 0;
  private buf: Buffer;
  /** The next unread byte in `buf`, and the end of what it holds. */
  private start = 0;
  private end = 0;
  /** Where the next read starts in the file. */
  private pos = 0;

  private constructor(
    private readonly path: string,
    readonly size: number,
    readBytes: number,
  ) {
    this.buf = Buffer.allocUnsafe(Math.max(1, Math.min(readBytes, size)));
  }

  /** Null when the file is not there or cannot be read. */
  static open(path: string, readBytes: number): FileLines | null {
    try {
      const stat = statSync(path);
      return stat.isFile() ? new FileLines(path, stat.size, readBytes) : null;
    } catch {
      return null;
    }
  }

  /** The next line's bytes without its newline, valid until the next call; null after the last. */
  next(): Buffer | null {
    for (;;) {
      const newline = this.buf.indexOf(10, this.start);
      if (newline !== -1 && newline < this.end) {
        const line = this.buf.subarray(this.start, newline);
        this.at = this.pos - this.end + this.start;
        this.start = newline + 1;
        return line;
      }
      if (this.fill()) continue;
      if (this.start === this.end) return null;
      this.torn = true;
      this.at = this.pos - this.end + this.start;
      const line = this.buf.subarray(this.start, this.end);
      this.start = this.end;
      return line;
    }
  }

  private fill(): boolean {
    if (this.pos >= this.size) return false;
    const held = this.end - this.start;
    if (this.start > 0) {
      this.buf.copyWithin(0, this.start, this.end);
      this.start = 0;
      this.end = held;
    }
    if (this.end === this.buf.length) {
      const bigger = Buffer.allocUnsafe(Math.min(this.buf.length * 2, held + (this.size - this.pos)));
      this.buf.copy(bigger, 0, 0, this.end);
      this.buf = bigger;
    }
    const fd = openSync(this.path, "r");
    let read: number;
    try {
      read = readSync(fd, this.buf, this.end, Math.min(this.buf.length - this.end, this.size - this.pos), this.pos);
    } finally {
      closeSync(fd);
    }
    if (read <= 0) {
      this.pos = this.size;
      return false;
    }
    this.end += read;
    this.pos += read;
    return true;
  }
}

/** Lines written to a new file (owner-only) through one buffer. */
class FileWriter {
  private readonly fd: number;
  private readonly buf = Buffer.allocUnsafe(MAX_READ);
  private used = 0;

  constructor(private readonly path: string) {
    this.fd = openSync(path, "w", 0o600);
  }

  line(bytes: Buffer): void {
    if (this.used + bytes.length + 1 > this.buf.length) this.flush();
    if (bytes.length + 1 > this.buf.length) {
      this.write(bytes);
      this.write(NEWLINE);
      return;
    }
    bytes.copy(this.buf, this.used);
    this.buf[this.used + bytes.length] = 10;
    this.used += bytes.length + 1;
  }

  close(): void {
    this.flush();
    closeSync(this.fd);
  }

  /** After a failure: the partial file goes. */
  abandon(): void {
    try {
      closeSync(this.fd);
    } catch {
      // Closed already.
    }
    rmSync(this.path, { force: true });
  }

  private flush(): void {
    this.write(this.buf.subarray(0, this.used));
    this.used = 0;
  }

  private write(bytes: Buffer): void {
    for (let at = 0; at < bytes.length; ) at += writeSync(this.fd, bytes, at, bytes.length - at);
  }
}

const NEWLINE = Buffer.from("\n");
