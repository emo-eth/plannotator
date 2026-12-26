/**
 * The person's Priority in the store: a file outside the event log. What can
 * regress: an add or remove writing a store line or moving a row's section,
 * an Undo not writing back the first time of an add, an archive leaving the
 * add in place, the file outliving a deleted thread across a restart, and a
 * newer or unreadable file being written over. The property runs a store with
 * Priority beside a twin that never uses it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fc from "fast-check";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxError } from "./schema";
import { InboxStore } from "./store";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function open(now?: () => Date) {
  const dir = mkdtempSync(join(tmpdir(), "plannotator-inbox-store-priority-"));
  roots.push(dir);
  const store = InboxStore.open(dir, now ? { now } : {});
  const project = store.ensureProject({ name: "repo", root: "/work/repo" });
  return { dir, store, project };
}

/** A store whose every look at the clock is a minute on, so no two writes share a time. */
function ticking() {
  let clock = Date.parse("2026-12-20T10:00:00.000Z");
  const opened = open(() => new Date((clock += 60_000)));
  const row = (id: string) => opened.store.priorityRanking().find((r) => r.thread_id === id);
  return { ...opened, row, by: { host: "claude-code", session: "ses_a" } as never };
}

const agent = (session: string) => ({ kind: "agent" as const, host: "claude-code", session, name: "Claude Code" });
const ASK = ":::question\nWhich index?\n\n- [ ] Pagefind\n- [ ] Orama\n:::";
const file = (dir: string) => join(dir, "inbox", "priority.json");
const added = (store: InboxStore) => store.priorities().threads.map((e) => e.thread_id);

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof InboxError) return error.code;
    throw error;
  }
  return "ok";
}

describe("the person's Priority in the store", () => {
  test("add keeps its first time, remove answers it, and the Undo writes exactly that back", () => {
    let clock = Date.parse("2026-11-12T10:00:00.000Z");
    const { dir, store, project } = open(() => new Date((clock += 60_000)));
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "Ship the rate-limit change?" }).message;
    const reply = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "Again", reply_to: a.id }).message;
    let told = 0;
    store.onPriorityChange(() => told++);
    const cursor = store.cursor();

    expect(store.setPriority(a.thread_id, true)).toEqual({ at: null, off_at: null, level: null, rank: null });
    const first = store.priorities().threads[0]!.at;
    expect(store.setPriority(a.thread_id, true)).toEqual({ at: first, off_at: null, level: 1, rank: 0 });
    expect(store.priorities().threads[0]!.at).toBe(first);
    expect(told).toBe(1);

    expect(JSON.parse(readFileSync(file(dir), "utf8"))).toEqual({ v: 2, threads: [{ thread_id: a.thread_id, at: first, level: 1, by_person: true }], off: [] });
    expect(statSync(file(dir)).mode & 0o777).toBe(0o600);

    const before = store.setPriority(a.thread_id, false);
    expect(before).toEqual({ at: first, off_at: null, level: 1, rank: 0 });
    expect(added(store)).toEqual([]);
    // The person's Remove keeps agents from ranking it (`off`), and its Undo ends that too.
    expect(JSON.parse(readFileSync(file(dir), "utf8"))).toEqual({ v: 2, threads: [], off: [{ thread_id: a.thread_id, at: expect.any(String) }] });

    expect(store.restorePriority(a.thread_id, before)).toEqual({ at: null, off_at: expect.any(String), level: null, rank: null });
    expect(store.priorities().off).toEqual([]);
    expect(store.priorities().threads).toEqual([{ thread_id: a.thread_id, at: first, level: 1, by_person: true }]);
    // None of it is a store line.
    expect(store.cursor()).toBe(cursor);

    // A reply is not a thread; an unknown id and a bad restore are refused.
    expect(code(() => store.setPriority(reply.id, true))).toBe("thread_not_found");
    expect(code(() => store.setPriority("msg_01K70000000000000000000099", true))).toBe("thread_not_found");
    for (const bad of [null, "x", { at: "soon", off_at: null }, { at: null }, [first, null]]) expect(code(() => store.restorePriority(a.thread_id, bad))).toBe("validation_error");
  });

  test("an archive drops the person's add; an archived thread takes no new add; a reply keeps it", () => {
    const { store, project } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: ASK }).message;
    store.setPriority(a.thread_id, true);
    const first = store.priorities().threads[0]!.at;
    store.sendReply(a.id, { idempotency_key: "k1", words: "Pagefind." });
    expect(added(store)).toEqual([a.thread_id]);

    let told = 0;
    store.onPriorityChange(() => told++);
    store.resolveThread(a.id, true, "person");
    expect(added(store)).toEqual([]);
    expect(told).toBe(1);
    expect(code(() => store.setPriority(a.thread_id, true))).toBe("thread_resolved");

    // Archive's Undo: unarchive, then the add comes back with its first time.
    store.resolveThread(a.id, false, "person");
    store.restorePriority(a.thread_id, { at: first, off_at: null });
    expect(store.priorities().threads).toEqual([{ thread_id: a.thread_id, at: first, level: 1, by_person: true }]);

    // An agent's resolve_message ends it too.
    store.resolveThread(a.id, true, "agent");
    expect(added(store)).toEqual([]);
  });

  test("a deleted thread's entry is pruned at the next load (a restart included), and the listeners hear it", () => {
    const { dir, store, project } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "One" }).message;
    const b = store.sendMessage({ project_id: project.id, author: agent("ses_b"), body: "Two" }).message;
    store.setPriority(a.thread_id, true);
    store.setPriority(b.thread_id, true);
    let told = 0;
    store.onPriorityChange(() => told++);
    store.deleteThread(a.thread_id);
    expect(added(store)).toEqual([b.thread_id]);
    expect(told).toBe(1);

    // An entry for a thread this store never had (a file from an older run) goes at open, and the file is written back.
    const raw = JSON.parse(readFileSync(file(dir), "utf8"));
    raw.threads.push({ thread_id: "msg_01K70000000000000000000099", at: "2026-11-01T00:00:00.000Z" });
    writeFileSync(file(dir), JSON.stringify(raw));
    const again = InboxStore.open(dir);
    expect(added(again)).toEqual([b.thread_id]);
    expect(JSON.parse(readFileSync(file(dir), "utf8")).threads.map((e: { thread_id: string }) => e.thread_id)).toEqual([b.thread_id]);
  });

  test("a newer priority.json is refused and kept; an unreadable one is moved aside, never wiped", () => {
    const { dir, store, project } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "One" }).message;
    const newer = JSON.stringify({ v: 3, threads: [{ thread: "x" }] });
    writeFileSync(file(dir), newer);
    expect(code(() => store.setPriority(a.thread_id, true))).toBe("priority_newer");
    expect(readFileSync(file(dir), "utf8")).toBe(newer);

    const bytes = '{"v":1,"threads":[';
    writeFileSync(file(dir), bytes);
    store.setPriority(a.thread_id, true);
    const aside = readdirSync(join(dir, "inbox")).filter((n) => n.startsWith("priority.json.unreadable-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, "inbox", aside[0]!), "utf8")).toBe(bytes);
    expect(added(store)).toEqual([a.thread_id]);
  });

  test("property: Priority never changes a row, a section, a question, a read or the cursor", () => {
    type Op =
      | { kind: "send"; session: number; ask: boolean; name: number | null }
      | { kind: "add"; thread: number }
      | { kind: "remove"; thread: number }
      | { kind: "level"; thread: number; level: 0 | 1 | 2 | 3 }
      | { kind: "move"; thread: number; other: number; after: boolean }
      | { kind: "undo"; thread: number }
      | { kind: "read"; thread: number }
      | { kind: "resolve"; thread: number };
    const op: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ kind: fc.constant("send" as const), session: fc.nat(3), ask: fc.boolean(), name: fc.option(fc.nat(2), { nil: null }) }),
      fc.record({ kind: fc.constant("add" as const), thread: fc.nat(12) }),
      fc.record({ kind: fc.constant("remove" as const), thread: fc.nat(12) }),
      fc.record({ kind: fc.constant("level" as const), thread: fc.nat(12), level: fc.constantFrom(0 as const, 1 as const, 2 as const, 3 as const) }),
      fc.record({ kind: fc.constant("move" as const), thread: fc.nat(12), other: fc.nat(12), after: fc.boolean() }),
      fc.record({ kind: fc.constant("undo" as const), thread: fc.nat(12) }),
      fc.record({ kind: fc.constant("read" as const), thread: fc.nat(12) }),
      fc.record({ kind: fc.constant("resolve" as const), thread: fc.nat(12) }),
    );
    fc.assert(
      fc.property(fc.array(op, { minLength: 1, maxLength: 40 }), (ops) => {
        const withPriority = open();
        const twin = open();
        const threads: [string[], string[]] = [[], []];
        const lastBefore = new Map<string, unknown>();
        const view = (store: InboxStore, ids: string[]) =>
          store
            .listRows()
            .map((row) =>
              JSON.stringify({ i: ids.indexOf(row.thread_id), section: row.section, unread: row.unread, unseen: row.unseen, questions: row.questions, read: (row.read_at ?? null) !== null, resolved: row.resolved_at !== null, priority: "priority" in row }),
            )
            .sort();
        for (const step of ops) {
          const cursorBefore = withPriority.store.cursor();
          if (step.kind === "send") {
            const landed: number[] = [];
            for (const [k, w] of [withPriority, twin].entries()) {
              const result = w.store.sendMessage({ project_id: w.project.id, author: agent(`ses_${step.session}`), body: step.ask ? ASK : "News", ...(step.name !== null ? { thread: `lane-${step.name}` } : {}) }).message;
              if (!threads[k]!.includes(result.thread_id)) threads[k]!.push(result.thread_id);
              landed.push(threads[k]!.indexOf(result.thread_id));
            }
            expect(landed[0]).toBe(landed[1]);
            continue;
          }
          if (step.kind === "read" || step.kind === "resolve") {
            for (const [k, w] of [withPriority, twin].entries()) {
              const id = threads[k]![step.thread];
              if (!id) continue;
              if (step.kind === "read") code(() => w.store.markRead(id, true));
              else w.store.resolveThread(id, true, "person");
            }
            continue;
          }
          // Priority runs on one store only.
          const id = threads[0]![step.thread];
          if (!id) continue;
          if (step.kind === "add") code(() => lastBefore.set(id, withPriority.store.setPriority(id, true)));
          if (step.kind === "remove") lastBefore.set(id, withPriority.store.setPriority(id, false));
          if (step.kind === "level") code(() => lastBefore.set(id, withPriority.store.setPriorityLevel(id, step.level)));
          if (step.kind === "move") {
            const other = threads[0]![step.other];
            if (other) code(() => lastBefore.set(id, withPriority.store.placePriority(id, step.after ? { after: other } : { before: other })));
          }
          if (step.kind === "undo" && lastBefore.has(id)) withPriority.store.restorePriority(id, lastBefore.get(id));
          expect(withPriority.store.cursor()).toBe(cursorBefore);
          expect(view(withPriority.store, threads[0]!)).toEqual(view(twin.store, threads[1]!));
          const ids = added(withPriority.store);
          expect(new Set(ids).size).toBe(ids.length);
          // The person's order is always by level: no level drawn after a less urgent one.
          const levels = withPriority.store.priorities().threads.map((e) => e.level);
          expect(levels).toEqual([...levels].sort((a, b) => a - b));
        }
        expect(view(withPriority.store, threads[0]!)).toEqual(view(twin.store, threads[1]!));
        expect(withPriority.store.cursor()).toBe(twin.store.cursor());
      }),
      { numRuns: 60 },
    );
  });

  test("property: a write and then its Undo leave the person's order exactly as it was", () => {
    type Write = { kind: "add" } | { kind: "remove" } | { kind: "level"; level: 0 | 1 | 2 | 3 } | { kind: "move"; other: number; after: boolean };
    const write: fc.Arbitrary<Write> = fc.oneof(
      fc.constant({ kind: "add" as const }),
      fc.constant({ kind: "remove" as const }),
      fc.record({ kind: fc.constant("level" as const), level: fc.constantFrom(0 as const, 1 as const, 2 as const, 3 as const) }),
      fc.record({ kind: fc.constant("move" as const), other: fc.nat(7), after: fc.boolean() }),
    );
    // A start: some of eight threads in Priority, each at a level, in a shuffled order; then one write and its Undo.
    const start = fc.array(fc.record({ thread: fc.nat(7), level: fc.constantFrom(0 as const, 1 as const, 2 as const, 3 as const) }), { maxLength: 12 });
    fc.assert(
      fc.property(start, fc.nat(7), write, (seed, target, step) => {
        const { store, project } = open();
        const ids = Array.from({ length: 8 }, (_, i) => store.sendMessage({ project_id: project.id, author: agent(`ses_${i}`), body: `Thread ${i}` }).message.thread_id);
        for (const { thread, level } of seed) store.setPriorityLevel(ids[thread]!, level);
        const order = JSON.stringify(store.priorities().threads);
        const id = ids[target]!;
        let before: unknown;
        const result = code(() => {
          if (step.kind === "add") before = store.setPriority(id, true);
          if (step.kind === "remove") before = store.setPriority(id, false);
          if (step.kind === "level") before = store.setPriorityLevel(id, step.level);
          if (step.kind === "move") before = store.placePriority(id, step.after ? { after: ids[step.other]! } : { before: ids[step.other]! });
        });
        if (result !== "ok") {
          // A refused write changes nothing.
          expect(JSON.stringify(store.priorities().threads)).toBe(order);
          return;
        }
        store.restorePriority(id, before);
        expect(JSON.stringify(store.priorities().threads)).toBe(order);
      }),
      { numRuns: 200 },
    );
  });
});

describe("Priority levels and the person's order", () => {
  function threadsIn(store: InboxStore, count: number) {
    const project = store.ensureProject({ name: "repo", root: "/work/repo" });
    return Array.from({ length: count }, (_, i) => store.sendMessage({ project_id: project.id, author: agent(`ses_${i}`), body: `Thread ${i}` }).message.thread_id);
  }
  const order = (store: InboxStore) => store.priorities().threads.map((e) => [e.thread_id, e.level] as const);

  test("Add puts a thread last in P1; a level moves it to the end of that level; the same level again changes nothing", () => {
    const { store } = open();
    const [a, b, c] = threadsIn(store, 3);
    store.setPriority(a!, true);
    store.setPriority(b!, true);
    expect(order(store)).toEqual([[a, 1], [b, 1]]);
    store.setPriorityLevel(b!, 0);
    expect(order(store)).toEqual([[b, 0], [a, 1]]);
    // A thread not in Priority is added at the level it was given.
    store.setPriorityLevel(c!, 0);
    expect(order(store)).toEqual([[b, 0], [c, 0], [a, 1]]);
    const before = store.setPriorityLevel(c!, 0);
    expect(before).toEqual({ at: expect.any(String), off_at: null, level: 0, rank: 1 });
    expect(order(store)).toEqual([[b, 0], [c, 0], [a, 1]]);
  });

  test("Move up and Move down take the other thread's level; a place beside a thread not in Priority is refused", () => {
    const { store } = open();
    const [a, b, c, d] = threadsIn(store, 4);
    store.setPriorityLevel(a!, 0);
    store.setPriorityLevel(b!, 1);
    store.setPriorityLevel(c!, 2);
    // Move up from the top of P2 goes just before b, in P1.
    store.placePriority(c!, { before: b! });
    expect(order(store)).toEqual([[a, 0], [c, 1], [b, 1]]);
    // Move down from the end of P0 goes just after c, in P1.
    store.placePriority(a!, { after: c! });
    expect(order(store)).toEqual([[c, 1], [a, 1], [b, 1]]);
    expect(code(() => store.placePriority(a!, { after: d! }))).toBe("priority_place_gone");
    expect(code(() => store.placePriority(a!, { after: a! }))).toBe("priority_place_gone");
    expect(order(store)).toEqual([[c, 1], [a, 1], [b, 1]]);
  });

  test("bad levels and places are refused before anything is written", () => {
    const { dir, store } = open();
    const [a] = threadsIn(store, 1);
    for (const bad of [4, -1, 1.5, "1", null, undefined]) expect(code(() => store.setPriorityLevel(a!, bad))).toBe("validation_error");
    for (const bad of [null, {}, { before: "x" }, { up: a }, { before: a, after: a }, [a]]) expect(code(() => store.placePriority(a!, bad))).toBe("validation_error");
    expect(code(() => store.restorePriority(a!, { at: null, off_at: null, level: 7 }))).toBe("validation_error");
    expect(existsSync(file(dir))).toBe(false);
  });

  test("a v1 file keeps every add at P1, in the order the list drew them (newest activity first), and is written as v2", () => {
    let clock = Date.parse("2026-11-12T10:00:00.000Z");
    const first = open(() => new Date((clock += 60_000)));
    const [a, b, c] = threadsIn(first.store, 3);
    // c is the newest; then a reply makes a newer than c.
    first.store.sendMessage({ project_id: first.project.id, author: agent("ses_0"), body: "Again", reply_to: a! });
    writeFileSync(file(first.dir), JSON.stringify({ v: 1, threads: [b, c, a].map((thread_id) => ({ thread_id, at: "2026-11-12T09:00:00.000Z" })), off: [] }));
    const again = InboxStore.open(first.dir, {});
    expect(order(again)).toEqual([[a, 1], [c, 1], [b, 1]]);
    const written = JSON.parse(readFileSync(file(first.dir), "utf8"));
    expect(written.v).toBe(2);
    expect(written.threads.map((e: { thread_id: string; level: number }) => [e.thread_id, e.level])).toEqual([[a, 1], [c, 1], [b, 1]]);
  });

  test("an Undo from an older window or the phone (no level) keeps the thread's own level and place", () => {
    const { store } = open();
    const [a, b] = threadsIn(store, 2);
    store.setPriorityLevel(a!, 2);
    store.setPriorityLevel(b!, 2);
    const at = store.priorities().threads.find((e) => e.thread_id === a)!.at;
    store.restorePriority(a!, { at, off_at: null });
    expect(order(store)).toEqual([[a, 2], [b, 2]]);
    // Not in Priority: back at the default level, last.
    store.setPriority(a!, false);
    store.restorePriority(a!, { at, off_at: null });
    expect(order(store)).toEqual([[a, 1], [b, 2]]);
  });
});
