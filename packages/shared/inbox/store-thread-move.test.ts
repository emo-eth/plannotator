/**
 * Moving one thread to another project: the records change folder, not identity. What can regress: a line
 * that loses its seq or at (read cursors, first-seen order, archive order, histories), a message's files that stop
 * resolving, a question, annotation, card, Priority or reply draft left behind, an Undo that does not give back the
 * records as they were, a ghost thread stranded, a card yanked out of its project, a crash leaving two copies, and an
 * agent's send with the thread's name that no longer joins it from the new project.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxLine, InboxProject } from "@plannotator/core/inbox-types";
import { InboxError, parseInboxLine } from "./schema";
import { InboxStore } from "./store";
import { INBOX_THREAD_MOVE_FILE } from "./store-log/jsonl-log";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const A_ROOT = "/code/alpha";
const B_ROOT = "/code/bravo";
const PERSON = { kind: "person" as const };
const FILES = ["messages.jsonl", "questions.jsonl", "annotations.jsonl", "cards.jsonl", "steps.jsonl", "pulls.jsonl", "swarm.jsonl"];

function open() {
  const dataDir = mkdtempSync(join(tmpdir(), "plannotator-inbox-store-move-"));
  roots.push(dataDir);
  const store = InboxStore.open(dataDir);
  const a = store.ensureProject({ name: "alpha", root: A_ROOT });
  const b = store.ensureProject({ name: "bravo", root: B_ROOT });
  return { dataDir, store, a, b };
}

const agent = (session = "ses_alpha") => ({ kind: "agent" as const, host: "claude-code", session, name: "Claude Code" });

function send(store: InboxStore, project: string, body: string, extra: { thread?: string; subject?: string; reply_to?: string; session?: string; base_path?: string } = {}) {
  return store.sendMessage({
    project_id: project,
    author: agent(extra.session),
    body,
    thread: extra.thread,
    subject: extra.subject,
    reply_to: extra.reply_to,
    base_path: extra.base_path,
  }).message;
}

/** Every line the project's files hold, without its own project line. */
function folderLines(inboxDir: string, key: string): InboxLine[] {
  const folder = join(inboxDir, "projects", key);
  const out: InboxLine[] = [];
  for (const name of FILES) {
    let text: string;
    try {
      text = readFileSync(join(folder, name), "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      const line = parseInboxLine(raw);
      if (line) out.push(line);
    }
  }
  return out;
}

/** Every file of the project's folder, by name: a no-op is no byte changed. */
function folderBytes(inboxDir: string, key: string): Record<string, string> {
  const folder = join(inboxDir, "projects", key);
  const out: Record<string, string> = {};
  for (const name of readdirSync(folder).sort()) out[name] = readFileSync(join(folder, name), "utf8");
  return out;
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof InboxError) return error.code;
    throw error;
  }
  return "ok";
}

const lineOf = (lines: readonly InboxLine[], kind: InboxLine["kind"], id: string, seq?: number) =>
  lines.find((line) => line.kind === kind && line.id === id && (seq === undefined || line.seq === seq));

/** A line's record of a moved thread and its card all carry `project_id` (a project line never moves). */
const projectOf = (line: InboxLine): string | undefined =>
  line.kind === "project" || line.kind === "initiative" || line.kind === "scheduled" ? undefined : line.record.project_id;

function messageLine(lines: readonly InboxLine[], id: string, seq?: number): Extract<InboxLine, { kind: "message" }> {
  const line = lines.find((given): given is Extract<InboxLine, { kind: "message" }> => given.kind === "message" && given.id === id && (seq === undefined || given.seq === seq));
  if (!line) throw new Error(`No message line ${id}.`);
  return line;
}

/** A thread with three messages (one from a subfolder), a question, an annotation, a card that links only it, Priority and a reply draft. */
function movingThread(store: InboxStore, a: InboxProject) {
  const root = send(store, a.id, "Root words.", { thread: "search notes", subject: "Search notes" });
  const sub = send(store, a.id, "A reply from a subfolder.", { reply_to: root.id, base_path: join(a.root, "sub") });
  const asked = send(store, a.id, "Pick one.\n\n:::question\nWhich store?\n\n- [ ] Alpha\n- [ ] Bravo\n:::", { reply_to: root.id, session: "ses_bravo" });
  const annotation = store.saveMessageAnnotation(asked.id, { id: "ann_move", type: "COMMENT", originalText: "Pick one.", text: "I would try both." });
  const card = store.createCard({ project_id: a.id, by: PERSON, title: "Search work", threads: [root.thread_id] }).card;
  store.setPriority(root.thread_id, true);
  const draft = store.saveReplyDraft(root.thread_id, { body: "Half a reply.", base: null });
  return { root, sub, asked, annotation, card, draft };
}

describe("InboxStore.moveThread", () => {
  test("a thread with its messages, question, annotation, card, Priority and draft moves, and a reopen reads it all in the other project", () => {
    const { dataDir, store, a, b } = open();
    const moved = movingThread(store, a);
    const originals = folderLines(store.dir, a.key);
    const rootCursor = store.messageCursor(moved.root.thread_id)!;
    const cursor = store.cursor();

    expect(store.moveThread(moved.root.thread_id, b.id)).toEqual({ thread_id: moved.root.thread_id, from: a.id, to: b.id, moved: true });

    // In memory: the thread, its three messages, its question and the card are in B; Priority and the draft stay.
    expect(store.thread(moved.root.thread_id)!.project.id).toBe(b.id);
    expect(store.thread(moved.root.thread_id)!.messages.map((message) => message.id).sort()).toEqual([moved.root.id, moved.sub.id, moved.asked.id].sort());
    expect(store.messageAnswerable(moved.asked.id)).toBe(true);
    expect(store.questionsOf(moved.asked.id).map((question) => question.state)).toEqual(["open"]);
    expect(store.card(moved.card.id)!.project_id).toBe(b.id);
    expect(store.priorities().threads.map((entry) => entry.thread_id)).toContain(moved.root.thread_id);
    expect(store.replyDraft(moved.root.thread_id)!.body).toBe("Half a reply.");

    // Nothing old reads as new: the window's stream changes by the one root line the store writes again.
    expect(store.changesSince(cursor).map((line) => [line.kind, line.id])).toEqual([["message", moved.root.thread_id]]);
    expect(store.messageCursor(moved.root.thread_id)).toBe(rootCursor);

    // Every original line keeps its own seq and at; only project_id changed, and a message's base_path follows the folders.
    const inB = folderLines(store.dir, b.key);
    for (const original of originals) {
      const kept = lineOf(inB, original.kind, original.id, original.seq);
      expect(kept, `${original.kind} ${original.id} @${original.seq}`).toBeDefined();
      expect(kept!.at).toBe(original.at);
      expect(projectOf(kept!)).toBe(b.id);
    }
    expect(messageLine(inB, moved.root.id, rootCursor).record.base_path).toBe(A_ROOT);
    expect(messageLine(inB, moved.sub.id).record.base_path).toBe(join(A_ROOT, "sub"));
    expect(messageLine(inB, moved.asked.id).record.base_path).toBe(A_ROOT);

    // A's files no longer hold a line of it.
    expect(folderLines(store.dir, a.key)).toEqual([]);

    // A restart reads the same store: the row under B, its question answerable, the card, Priority and the draft there.
    const again = InboxStore.open(dataDir);
    expect(again.thread(moved.root.thread_id)!.project.id).toBe(b.id);
    expect(again.thread(moved.root.thread_id)!.messages).toHaveLength(3);
    expect(again.messageAnswerable(moved.asked.id)).toBe(true);
    expect(again.questionsOf(moved.asked.id).map((question) => question.state)).toEqual(["open"]);
    expect(again.card(moved.card.id)!.project_id).toBe(b.id);
    expect(again.priorities().threads.map((entry) => entry.thread_id)).toContain(moved.root.thread_id);
    expect(again.replyDraft(moved.root.thread_id)!.body).toBe("Half a reply.");
    expect(again.listRows({ projectId: b.id }).map((row) => row.thread_id)).toContain(moved.root.thread_id);
    expect(again.listRows({ projectId: a.id }).map((row) => row.thread_id)).not.toContain(moved.root.thread_id);
    expect(again.messageCursor(moved.root.thread_id)).toBe(rootCursor);
  });

  test("an Undo moves it back and gives back every record as it was, base_paths and all", () => {
    const { dataDir, store, a, b } = open();
    const moved = movingThread(store, a);
    const originals = folderLines(store.dir, a.key);
    store.moveThread(moved.root.thread_id, b.id);
    expect(store.moveThread(moved.root.thread_id, a.id)).toEqual({ thread_id: moved.root.thread_id, from: b.id, to: a.id, moved: true });
    const again = InboxStore.open(dataDir);
    const restored = folderLines(store.dir, a.key);
    for (const original of originals) {
      expect(lineOf(restored, original.kind, original.id, original.seq), `${original.kind} ${original.id} @${original.seq}`).toEqual(original);
    }
    expect(folderLines(store.dir, b.key)).toEqual([]);
    expect(again.thread(moved.root.thread_id)!.project.id).toBe(a.id);
    expect(again.priorities().threads.map((entry) => entry.thread_id)).toContain(moved.root.thread_id);
    expect(again.replyDraft(moved.root.thread_id)!.body).toBe("Half a reply.");
    // The record the person reads is byte for byte the one before the move (no base_path added by it).
    expect(JSON.stringify(lineOf(restored, "message", moved.root.id, store.messageCursor(moved.root.thread_id)!))).toBe(
      JSON.stringify(lineOf(originals, "message", moved.root.id)!),
    );
  });

  test("a card that also links a thread staying behind stays in its project, with both links", () => {
    const { dataDir, store, a, b } = open();
    const one = send(store, a.id, "One.", { thread: "one" });
    const two = send(store, a.id, "Two.", { thread: "two" });
    const card = store.createCard({ project_id: a.id, by: PERSON, title: "Both threads", threads: [one.thread_id, two.thread_id] }).card;
    store.moveThread(one.thread_id, b.id);
    for (const reader of [store, InboxStore.open(dataDir)]) {
      const kept = reader.card(card.id)!;
      expect(kept.project_id).toBe(a.id);
      expect(kept.threads).toEqual([one.thread_id, two.thread_id]);
      expect(reader.cardWire(kept).threads).toEqual([one.thread_id, two.thread_id]);
    }
    expect(folderLines(store.dir, a.key).filter((line) => line.kind === "card" && line.id === card.id)).toHaveLength(1);
    expect(folderLines(store.dir, b.key).filter((line) => line.kind === "card")).toEqual([]);
  });

  test("a swarm's ghost thread moves with its thread, together with the swarm line, and is refused alone", () => {
    const { dataDir, store, a, b } = open();
    const moved = movingThread(store, a);
    const ghost = store.ghostThreadFor(moved.root.thread_id);
    const words = store.writeGhostMessage(ghost.id, PERSON, "Ghost words.", []);
    // The thread's group record, as a group's start writes it, appended to the project's own file.
    const record = { id: moved.root.thread_id, thread_id: moved.root.thread_id, project_id: a.id, on: true, ghost_id: ghost.id, members: [], started_at: moved.root.created_at, updated_at: moved.root.created_at };
    const line = { v: 1, seq: store.cursor() + 1, at: moved.root.created_at, kind: "swarm", id: record.id, record };
    appendFileSync(join(store.dir, "projects", a.key, "swarm.jsonl"), `${JSON.stringify(line)}\n`);
    const reopened = InboxStore.open(dataDir);

    expect(code(() => reopened.moveThread(ghost.id, b.id))).toBe("validation_error");
    expect(folderLines(store.dir, a.key).some((line) => line.id === ghost.id)).toBe(true);

    expect(reopened.moveThread(moved.root.thread_id, b.id).moved).toBe(true);
    const again = InboxStore.open(dataDir);
    expect(again.ghostParentOf(ghost.id)).toBe(moved.root.thread_id);
    expect(again.thread(ghost.id)!.project.id).toBe(b.id);
    expect(again.ghostMessages(ghost.id).map((message) => message.id)).toEqual([words.id]);
    expect(again.swarmOf(moved.root.thread_id)!.project_id).toBe(b.id);
    expect(folderLines(store.dir, a.key)).toEqual([]);
  });

  test("moving to the project it is already in answers moved: false and writes no byte", () => {
    const { store, a } = open();
    const moved = movingThread(store, a);
    const before = folderBytes(store.dir, a.key);
    const cursor = store.cursor();
    expect(store.moveThread(moved.root.thread_id, a.id)).toEqual({ thread_id: moved.root.thread_id, from: a.id, to: a.id, moved: false });
    expect(store.cursor()).toBe(cursor);
    expect(folderBytes(store.dir, a.key)).toEqual(before);
  });

  test("refuses a reply in place of a thread and an unknown project", () => {
    const { store, a, b } = open();
    const moved = movingThread(store, a);
    expect(code(() => store.moveThread(moved.sub.id, b.id))).toBe("thread_not_found");
    expect(code(() => store.moveThread("msg_01M8MZMFB6QGC79A3JXQPM1BAD", b.id))).toBe("thread_not_found");
    expect(code(() => store.moveThread(moved.root.thread_id, "prj_01ARZ3NDEKTSV4RRFFQ69G5FAV"))).toBe("project_not_found");
  });

  test("a damaged move journal cannot write outside the project folders or discard a pending move", () => {
    const { dataDir, store, a, b } = open();
    const root = send(store, a.id, "Still here.");
    const path = join(store.dir, INBOX_THREAD_MOVE_FILE);
    const journal = JSON.stringify({ from: a, to: { ...b, key: "../other" }, threads: [root.id], messages: [root.id], cards: [] });
    writeFileSync(path, journal);
    expect(() => InboxStore.open(dataDir)).toThrow("Invalid thread-move.json");
    expect(readFileSync(path, "utf8")).toBe(journal);
    expect(folderLines(store.dir, a.key).map((line) => line.id)).toEqual([root.id]);
    expect(existsSync(join(store.dir, "other"))).toBe(false);
  });

  test("a crash after the journal and one target append is finished on the next open, with no line twice", () => {
    const { dataDir, store, a, b } = open();
    const root = send(store, a.id, "Root.", { thread: "crash" });
    const reply = send(store, a.id, "Reply.", { reply_to: root.id });
    const originalMessages = folderLines(store.dir, a.key).filter((line): line is Extract<InboxLine, { kind: "message" }> => line.kind === "message");
    const rootLine = originalMessages.find((line) => line.id === root.id)!;

    // The journal the store writes before touching a file, and one line already in the target: a crash between appends.
    writeFileSync(
      join(store.dir, INBOX_THREAD_MOVE_FILE),
      JSON.stringify({
        from: { key: a.key, id: a.id, root: a.root },
        to: { key: b.key, id: b.id, root: b.root },
        threads: [root.thread_id],
        messages: [root.id, reply.id],
        cards: [],
      }),
    );
    // The second append stopped in the middle of a line.
    writeFileSync(join(store.dir, "projects", b.key, "messages.jsonl"), `${JSON.stringify({ ...rootLine, record: { ...rootLine.record, project_id: b.id, base_path: a.root } })}\n{"v":`);

    const again = InboxStore.open(dataDir);
    expect(existsSync(join(store.dir, INBOX_THREAD_MOVE_FILE))).toBe(false);
    expect(again.thread(root.thread_id)!.project.id).toBe(b.id);
    expect(again.thread(root.thread_id)!.messages.map((message) => message.id).sort()).toEqual([root.id, reply.id].sort());
    const inB = folderLines(store.dir, b.key).filter((line) => line.kind === "message");
    expect(inB.map((line) => `${line.id}@${line.seq}`).sort()).toEqual(originalMessages.map((line) => `${line.id}@${line.seq}`).sort());
    expect(new Set(inB.map((line) => `${line.id}@${line.seq}`)).size).toBe(inB.length);
    expect(folderLines(store.dir, a.key)).toEqual([]);
  });

  test("a source file that cannot be read (not missing) keeps the journal, and the next open finishes the move", () => {
    // Root reads past a file's mode, so the failure this guards cannot be staged on a root CI.
    if (process.getuid?.() === 0) return;
    const { dataDir, store, a, b } = open();
    const root = send(store, a.id, "Root.", { thread: "unreadable" });
    const reply = send(store, a.id, "Reply.", { reply_to: root.id });
    writeFileSync(
      join(store.dir, INBOX_THREAD_MOVE_FILE),
      JSON.stringify({
        from: { key: a.key, id: a.id, root: a.root },
        to: { key: b.key, id: b.id, root: b.root },
        threads: [root.thread_id],
        messages: [root.id, reply.id],
        cards: [],
      }),
    );
    const messages = join(store.dir, "projects", a.key, "messages.jsonl");
    chmodSync(messages, 0o000);
    expect(() => InboxStore.open(dataDir)).toThrow();
    // The failure was not "nothing left to move": the journal stays for the next read.
    expect(existsSync(join(store.dir, INBOX_THREAD_MOVE_FILE))).toBe(true);
    chmodSync(messages, 0o600);

    const again = InboxStore.open(dataDir);
    expect(existsSync(join(store.dir, INBOX_THREAD_MOVE_FILE))).toBe(false);
    expect(again.thread(root.thread_id)!.project.id).toBe(b.id);
    expect(again.thread(root.thread_id)!.messages.map((message) => message.id).sort()).toEqual([root.id, reply.id].sort());
    expect(folderLines(store.dir, a.key)).toEqual([]);
  });

  test("writes during a failed move wait for the read, then follow the thread to its new project", () => {
    if (process.getuid?.() === 0) return;
    const { store, a, b } = open();
    const root = send(store, a.id, "Root.", { thread: "follow", subject: "Follow" });
    const other = send(store, a.id, "Other.", { thread: "other" });
    const messages = join(store.dir, "projects", a.key, "messages.jsonl");
    const journalPath = join(store.dir, INBOX_THREAD_MOVE_FILE);
    const sizeBefore = statSync(messages).size;
    chmodSync(messages, 0o000);
    expect(() => store.moveThread(root.thread_id, b.id)).toThrow();
    expect(existsSync(journalPath)).toBe(true);
    const journal = readFileSync(journalPath, "utf8");

    // Nothing is written from the view that predates the journal: a reply waits, and a later move does not replace it.
    expect(() => send(store, a.id, "While the move waits.", { reply_to: root.id })).toThrow();
    expect(() => store.moveThread(other.id, b.id)).toThrow();
    expect(readFileSync(journalPath, "utf8")).toBe(journal);
    expect(statSync(messages).size).toBe(sizeBefore);
    chmodSync(messages, 0o600);

    const reply = send(store, a.id, "After the move.\n\n:::question\nWhich one?\n\n- [ ] One\n- [ ] Two\n:::", { reply_to: root.id });
    // The reply was built by the view that still had the thread in A; the write read the log first, finished the move,
    // and put the reply, and its question, where the thread is now.
    expect(reply.project_id).toBe(b.id);
    expect(existsSync(journalPath)).toBe(false);
    expect(store.thread(root.thread_id)!.project.id).toBe(b.id);
    expect(store.thread(root.thread_id)!.messages.map((message) => message.id)).toContain(reply.id);
    const inB = folderLines(store.dir, b.key);
    expect(messageLine(inB, reply.id).record.project_id).toBe(b.id);
    // Its relative files were written against the old folder, so the reply keeps that folder as its base.
    expect(messageLine(inB, reply.id).record.base_path).toBe(a.root);
    expect(inB.some((line) => line.kind === "question" && line.record.message_id === reply.id && line.record.project_id === b.id)).toBe(true);
    // The thread that stayed behind is all the old folder still holds.
    expect(folderLines(store.dir, a.key).map((line) => line.id)).toEqual([other.id]);
    expect(store.thread(other.id)!.project.id).toBe(a.id);
  });

  test("a move made while another journal waits finishes that move first, so no line is left behind or written twice", () => {
    const { store, a, b } = open();
    const first = send(store, a.id, "First.", { thread: "first" });
    const second = send(store, a.id, "Second.", { thread: "second" });
    const firstLines = folderLines(store.dir, a.key).filter((line) => line.kind === "message" && line.record.thread_id === first.thread_id);
    writeFileSync(
      join(store.dir, INBOX_THREAD_MOVE_FILE),
      JSON.stringify({
        from: { key: a.key, id: a.id, root: a.root },
        to: { key: b.key, id: b.id, root: b.root },
        threads: [first.thread_id],
        messages: firstLines.map((line) => line.id),
        cards: [],
      }),
    );

    expect(store.moveThread(second.thread_id, b.id).moved).toBe(true);
    expect(existsSync(join(store.dir, INBOX_THREAD_MOVE_FILE))).toBe(false);
    const inB = folderLines(store.dir, b.key);
    const keys = (lines: readonly InboxLine[]) => lines.map((line) => `${line.kind}:${line.id}:${line.seq}`);
    for (const key of keys(firstLines)) expect(keys(inB).filter((one) => one === key)).toHaveLength(1);
    expect(folderLines(store.dir, a.key)).toEqual([]);
    expect(store.thread(first.thread_id)!.project.id).toBe(b.id);
    expect(store.thread(second.thread_id)!.project.id).toBe(b.id);
  });

  test("moving out of and into a combined project member works, and the name still routes there", () => {
    const { dataDir, store, a, b } = open();
    const c = store.ensureProject({ name: "charlie", root: "/code/charlie" });
    store.combineProject(c.id, b.id);
    const sent = send(store, a.id, "Member move.", { thread: "member" });
    expect(store.moveThread(sent.thread_id, c.id)).toEqual({ thread_id: sent.thread_id, from: a.id, to: c.id, moved: true });
    // The record lives in the member's folder; the row reads under the group head, as a combined project's rows do.
    expect(store.message(sent.thread_id)!.project_id).toBe(c.id);
    expect(store.thread(sent.thread_id)!.project.id).toBe(b.id);
    expect(store.listRows({ projectId: b.id }).map((row) => row.thread_id)).toContain(sent.thread_id);
    // From the group's head, the name routes into the moved thread where it now is.
    expect(send(store, b.id, "From the head.", { thread: "member" }).thread_id).toBe(sent.thread_id);
    expect(store.moveThread(sent.thread_id, b.id)).toEqual({ thread_id: sent.thread_id, from: c.id, to: b.id, moved: true });
    const again = InboxStore.open(dataDir);
    expect(again.message(sent.thread_id)!.project_id).toBe(b.id);
    expect(again.thread(sent.thread_id)!.project.id).toBe(b.id);
    expect(folderLines(store.dir, c.key)).toEqual([]);
    expect(folderLines(store.dir, a.key)).toEqual([]);
  });

  test("an agent's later send with the thread's name joins the moved thread from its new project", () => {
    const { dataDir, store, a, b } = open();
    const sent = send(store, a.id, "Named thread.", { thread: "release notes" });
    store.moveThread(sent.thread_id, b.id);
    const again = InboxStore.open(dataDir);
    expect(send(again, b.id, "Later, from bravo.", { thread: "release notes" }).thread_id).toBe(sent.thread_id);
    // The old project no longer answers to it: a send there starts a thread of its own.
    expect(send(again, a.id, "From alpha again.", { thread: "release notes" }).thread_id).not.toBe(sent.thread_id);
  });
});
