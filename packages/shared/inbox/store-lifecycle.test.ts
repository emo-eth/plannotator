/**
 * A thread's lifecycle marks in the store (GRO-509): a file outside the event log. What can regress: a mark not
 * archiving or unarchiving as it says, the archive's hygiene leaving a mark that no longer holds, an Undo not writing
 * back both the mark and the archive, a mark lost across a reopen or a file a newer Plannotator keeps being written
 * over, a store line written for a mark, and the migration: an Inbox from before states must load with archived
 * threads finished and open ones by their facts, writing nothing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INBOX_LIFECYCLE_NOTE_MAX, INBOX_STALL_MS } from "@plannotator/core/inbox-lifecycle";
import { InboxError } from "./schema";
import { InboxStore } from "./store";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const T0 = Date.parse("2026-12-01T10:00:00.000Z");

function open(clock = { now: T0 }) {
  const dir = mkdtempSync(join(tmpdir(), "plannotator-inbox-store-lifecycle-"));
  roots.push(dir);
  const now = () => new Date(clock.now);
  const store = InboxStore.open(dir, { now });
  const project = store.ensureProject({ name: "repo", root: "/work/repo" });
  return { dir, store, project, clock, now };
}

const agent = (session: string) => ({ kind: "agent" as const, host: "claude-code", session, name: "Claude Code" });
const ASK = ":::question\nWhich index?\n\n- [ ] Pagefind\n- [ ] Orama\n:::";
const file = (dir: string) => join(dir, "inbox", "lifecycle.json");
/** The row as the list builds it (`listRows`: it carries `lifecycle`). */
const rowOf = (store: InboxStore, threadId: string) => store.listRows({}).find((row) => row.thread_id === threadId)!;
const stateOf = (store: InboxStore, threadId: string) => rowOf(store, threadId).lifecycle!.state;

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof InboxError) return error.code;
    throw error;
  }
  return "ok";
}

describe("a thread's lifecycle in the store", () => {
  test("finished and rejected archive the thread; working and stalled unarchive it; each is read back on the row", () => {
    const { dir, store, project } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "Rollout notes" }).message;
    let told = 0;
    store.onLifecycleChange(() => told++);

    expect(stateOf(store, a.thread_id)).toBe("working");
    expect(existsSync(file(dir))).toBe(false);

    expect(store.setLifecycle(a.thread_id, "finished", "person", "  shipped  ").before).toEqual({ mark: null, archived: false });
    expect(rowOf(store, a.thread_id).resolved_at).not.toBeNull();
    expect(rowOf(store, a.thread_id).lifecycle).toMatchObject({ state: "finished", mark: { state: "finished", by: "person", note: "shipped" } });
    expect(told).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(file(dir), "utf8"))).toEqual({ v: 1, threads: [{ thread_id: a.thread_id, state: "finished", at: new Date(T0).toISOString(), by: "person", note: "shipped" }] });
    expect(statSync(file(dir)).mode & 0o777).toBe(0o600);

    // A mark of another kind unarchives, and the finished mark goes with the archive.
    expect(store.setLifecycle(a.thread_id, "rejected", "agent").before.archived).toBe(true);
    expect(stateOf(store, a.thread_id)).toBe("rejected");
    expect(store.setLifecycle(a.thread_id, "stalled", "person").before.mark).toMatchObject({ state: "rejected", by: "agent" });
    expect(rowOf(store, a.thread_id).resolved_at).toBeNull();
    expect(stateOf(store, a.thread_id)).toBe("stalled");
    expect(store.setLifecycle(a.thread_id, "working", "person").before.mark).toMatchObject({ state: "stalled" });
    expect(stateOf(store, a.thread_id)).toBe("working");

    // Clear removes the mark only: no archive change.
    expect(store.setLifecycle(a.thread_id, null, "person").before.mark).toMatchObject({ state: "working" });
    expect(store.lifecycleMark(a.thread_id)).toBeNull();
    expect(existsSync(file(dir))).toBe(false);
    expect(store.lifecycleMarks().size).toBe(0);
  });

  test("a stalled mark reads stalled until the thread moves, then working; a note is cut to its limit", () => {
    const { store, project, clock } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "Waiting on CI" }).message;
    clock.now = T0 + 1000;
    store.setLifecycle(a.thread_id, "stalled", "person", "x".repeat(INBOX_LIFECYCLE_NOTE_MAX + 50));
    expect(store.lifecycleMark(a.thread_id)!.note).toHaveLength(INBOX_LIFECYCLE_NOTE_MAX);
    expect(stateOf(store, a.thread_id)).toBe("stalled");
    // The stall clock runs between reads: the same store, later, with nothing marked, is stalled by time.
    clock.now = T0 + INBOX_STALL_MS * 2;
    store.setLifecycle(a.thread_id, null, "person");
    expect(stateOf(store, a.thread_id)).toBe("stalled");
    store.setLifecycle(a.thread_id, "stalled", "person");
    clock.now += 1000;
    store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "CI is green", reply_to: a.id });
    expect(stateOf(store, a.thread_id)).toBe("working");
  });

  test("the archive's hygiene: archiving drops working and stalled, unarchiving drops finished and rejected", () => {
    const { store, project } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "One" }).message;
    store.setLifecycle(a.thread_id, "working", "person");
    store.resolveThread(a.id, true, "person");
    expect(store.lifecycleMark(a.thread_id)).toBeNull();
    // Archived with no mark: finished.
    expect(stateOf(store, a.thread_id)).toBe("finished");
    store.resolveThread(a.id, false, "person");
    expect(stateOf(store, a.thread_id)).toBe("working");

    store.setLifecycle(a.thread_id, "stalled", "person");
    store.resolveThread(a.id, true, "agent");
    expect(store.lifecycleMark(a.thread_id)).toBeNull();

    store.setLifecycle(a.thread_id, "rejected", "person");
    expect(store.lifecycleMark(a.thread_id)!.state).toBe("rejected");
    // An archive that was already there keeps its finished or rejected mark…
    store.resolveThread(a.id, true, "person");
    expect(store.lifecycleMark(a.thread_id)!.state).toBe("rejected");
    // …and the Unarchive drops it.
    store.resolveThread(a.id, false, "person");
    expect(store.lifecycleMark(a.thread_id)).toBeNull();
    expect(stateOf(store, a.thread_id)).toBe("working");
  });

  test("restore writes back both the mark and the archive, and answers what it replaced", () => {
    const { store, project } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: ASK }).message;
    expect(stateOf(store, a.thread_id)).toBe("action");

    const { before } = store.setLifecycle(a.thread_id, "finished", "person", "done");
    expect(before).toEqual({ mark: null, archived: false });
    expect(store.restoreLifecycle(a.thread_id, before).before).toMatchObject({ mark: { state: "finished" }, archived: true });
    expect(rowOf(store, a.thread_id).resolved_at).toBeNull();
    expect(store.lifecycleMark(a.thread_id)).toBeNull();
    expect(stateOf(store, a.thread_id)).toBe("action");

    // A rejected thread restored to the stalled mark it had before.
    const stalled = store.setLifecycle(a.thread_id, "stalled", "person", "later").before;
    const rejected = store.setLifecycle(a.thread_id, "rejected", "person").before;
    expect(rejected.mark).toMatchObject({ state: "stalled", note: "later" });
    store.restoreLifecycle(a.thread_id, rejected);
    expect(store.lifecycleMark(a.thread_id)).toMatchObject({ state: "stalled", note: "later" });
    expect(rowOf(store, a.thread_id).resolved_at).toBeNull();
    store.restoreLifecycle(a.thread_id, stalled);
    expect(store.lifecycleMark(a.thread_id)).toBeNull();

    // A bad restore and an unknown thread are refused and change nothing.
    for (const bad of [null, "x", {}, { archived: true }, { mark: null }, { mark: { state: "action", at: "2026-12-01T00:00:00Z", by: "person" }, archived: false }, { mark: { state: "stalled", at: "never", by: "person" }, archived: false }]) {
      expect(code(() => store.restoreLifecycle(a.thread_id, bad))).toBe("validation_error");
    }
    expect(code(() => store.setLifecycle("msg_01K70000000000000000000099", "finished", "person"))).toBe("thread_not_found");
  });

  test("a mark survives a reopen, a deleted thread's mark is pruned, and the file is written back without it", () => {
    const { dir, store, project, now } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "One" }).message;
    const b = store.sendMessage({ project_id: project.id, author: agent("ses_b"), body: "Two" }).message;
    store.setLifecycle(a.thread_id, "rejected", "agent", "not needed");
    store.setLifecycle(b.thread_id, "stalled", "person");

    const again = InboxStore.open(dir, { now });
    expect(again.lifecycleMark(a.thread_id)).toMatchObject({ state: "rejected", by: "agent", note: "not needed" });
    expect(again.lifecycleMark(b.thread_id)).toMatchObject({ state: "stalled", by: "person" });
    expect(stateOf(again, a.thread_id)).toBe("rejected");
    expect(stateOf(again, b.thread_id)).toBe("stalled");

    // An entry for a thread this store never had (and a repeated one) is dropped at open.
    const raw = JSON.parse(readFileSync(file(dir), "utf8"));
    raw.threads.push({ thread_id: "msg_01K70000000000000000000099", state: "finished", at: "2026-12-01T00:00:00.000Z", by: "person" });
    raw.threads.push({ ...raw.threads[0], state: "finished" });
    writeFileSync(file(dir), JSON.stringify(raw));
    const pruned = InboxStore.open(dir, { now });
    expect(pruned.lifecycleMark(a.thread_id)!.state).toBe("rejected");
    expect(JSON.parse(readFileSync(file(dir), "utf8")).threads.map((e: { thread_id: string }) => e.thread_id)).toEqual([a.thread_id, b.thread_id]);

    pruned.deleteThread(b.thread_id);
    expect(InboxStore.open(dir, { now }).lifecycleMark(b.thread_id)).toBeNull();
  });

  test("a missing, garbage or newer lifecycle.json reads as no marks; a newer one is never written over", () => {
    const { dir, store, project, now } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "One" }).message;
    expect(store.lifecycleMarks().size).toBe(0);

    for (const text of ["not json {", "[]", "null", JSON.stringify({ v: 1, threads: "x" }), JSON.stringify({ v: 1, threads: [{ thread_id: a.thread_id, state: "action", at: "x", by: "person" }, 7, null, { thread_id: "nope", state: "finished", at: "x", by: "person" }] })]) {
      writeFileSync(file(dir), text);
      const reopened = InboxStore.open(dir, { now });
      expect(reopened.lifecycleMarks().size).toBe(0);
      expect(stateOf(reopened, a.thread_id)).toBe("working");
    }

    // Garbage is moved aside, not lost, when the first mark is written.
    writeFileSync(file(dir), "not json {");
    const reopened = InboxStore.open(dir, { now });
    reopened.setLifecycle(a.thread_id, "stalled", "person");
    expect(readdirSync(join(dir, "inbox")).some((name) => name.startsWith("lifecycle.json.unreadable-"))).toBe(true);
    expect(JSON.parse(readFileSync(file(dir), "utf8")).threads).toHaveLength(1);

    // A newer version's file reads as no marks, refuses a write, and archives nothing.
    const newer = JSON.stringify({ v: 2, threads: [{ thread_id: a.thread_id, state: "finished", at: "2026-12-01T00:00:00.000Z", by: "person", extra: 1 }] });
    writeFileSync(file(dir), newer);
    const blocked = InboxStore.open(dir, { now });
    expect(blocked.lifecycleMarks().size).toBe(0);
    expect(code(() => blocked.setLifecycle(a.thread_id, "finished", "person"))).toBe("lifecycle_newer");
    expect(blocked.listRow(a.thread_id)!.resolved_at).toBeNull();
    expect(readFileSync(file(dir), "utf8")).toBe(newer);
  });

  test("the archive and the open list agree: archived rows carry their state in every read", () => {
    const { store, project } = open();
    const a = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: "One" }).message;
    const b = store.sendMessage({ project_id: project.id, author: agent("ses_b"), body: "Two" }).message;
    store.setLifecycle(a.thread_id, "rejected", "person");
    store.setLifecycle(b.thread_id, "finished", "person");
    const states = Object.fromEntries(store.listRows({}).map((row) => [row.thread_id, row.lifecycle?.state]));
    expect(states).toEqual({ [a.thread_id]: "rejected", [b.thread_id]: "finished" });
  });

  test("an Inbox from before states: archived threads read finished, open ones by their facts and the clock, and nothing is written", () => {
    const clock = { now: T0 };
    const { dir, store, project } = open(clock);
    const asking = store.sendMessage({ project_id: project.id, author: agent("ses_a"), body: ASK }).message;
    const recent = store.sendMessage({ project_id: project.id, author: agent("ses_b"), body: "Fresh work" }).message;
    clock.now = T0 + 3 * INBOX_STALL_MS;
    const quiet = store.sendMessage({ project_id: project.id, author: agent("ses_c"), body: "Newer note" }).message;
    const done = store.sendMessage({ project_id: project.id, author: agent("ses_d"), body: "Done work" }).message;
    store.resolveThread(done.id, true, "person");
    expect(existsSync(file(dir))).toBe(false);
    const before = readdirSync(join(dir, "inbox")).sort();

    const later = { now: T0 + 3 * INBOX_STALL_MS + 1000 };
    const reopened = InboxStore.open(dir, { now: () => new Date(later.now) });
    expect(stateOf(reopened, done.thread_id)).toBe("finished");
    expect(stateOf(reopened, asking.thread_id)).toBe("action");
    expect(stateOf(reopened, recent.thread_id)).toBe("stalled");
    expect(stateOf(reopened, quiet.thread_id)).toBe("working");
    // The stall clock runs on a store that stays open: the same row, a little over 48 hours later.
    later.now += INBOX_STALL_MS;
    expect(stateOf(reopened, quiet.thread_id)).toBe("stalled");
    expect(existsSync(file(dir))).toBe(false);
    expect(readdirSync(join(dir, "inbox")).sort()).toEqual(before);
  });
});
