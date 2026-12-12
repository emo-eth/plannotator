/**
 * `inboxLifecycleOf`, the one rule for a thread's state (GRO-509). What can regress: a thread that waits on the person
 * reading working, the 48 hour edge moving, a stalled mark outliving the movement it was set against, a finished mark
 * holding on a thread that is open again, and an archived thread reading anything but finished or rejected.
 */
import { describe, expect, test } from "bun:test";
import { INBOX_STALL_MS, inboxLifecycleOf, type InboxLifecycleFacts } from "./inbox-lifecycle";

const T0 = "2026-12-01T10:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();

function facts(patch: Record<string, unknown> = {}): InboxLifecycleFacts {
  return {
    section: "recent",
    resolved_at: null,
    questions: { open: 0, picked: 0, answered: 0, withdrawn: 0 },
    answered_not_sent: false,
    last_at: T0,
    unsent: null,
    guide_unanswered: false,
    steps_progress: null,
    run: null,
    scheduled_running: false,
    back_from_archive: false,
    ...patch,
  } as unknown as InboxLifecycleFacts;
}

const mark = (state: "finished" | "rejected" | "working" | "stalled", when: string) => ({ state, at: when, by: "person" as const });

describe("inboxLifecycleOf", () => {
  test("a thread with something waiting on the person is action, whatever else is true", () => {
    const now = Date.parse(T0) + 1000;
    expect(inboxLifecycleOf(facts({ questions: { open: 1 } }), null, now).state).toBe("action");
    expect(inboxLifecycleOf(facts({ questions: { open: 0, staged: 2 } }), null, now).state).toBe("action");
    expect(inboxLifecycleOf(facts({ answered_not_sent: true }), null, now).state).toBe("action");
    expect(inboxLifecycleOf(facts({ unsent: { reply_at: T0, picks: 0, comments: 0 } }), null, now).state).toBe("action");
    expect(inboxLifecycleOf(facts({ guide_unanswered: true }), null, now).state).toBe("action");
    for (const section of ["stopped", "holding", "waiting", "tagged"]) expect(inboxLifecycleOf(facts({ section }), null, now).state).toBe("action");
    // Waiting on the person beats a run, a long quiet and a stalled mark.
    expect(inboxLifecycleOf(facts({ questions: { open: 1 }, run: {} }), null, Date.parse(T0) + 10 * INBOX_STALL_MS).state).toBe("action");
    expect(inboxLifecycleOf(facts({ questions: { open: 1 } }), mark("stalled", at(5)), Date.parse(T0) + 10 * INBOX_STALL_MS).state).toBe("action");
  });

  test("a running launch or routine is working however long ago the last message was", () => {
    const late = Date.parse(T0) + 30 * INBOX_STALL_MS;
    expect(inboxLifecycleOf(facts({ run: { state: "running" } }), null, late).state).toBe("working");
    expect(inboxLifecycleOf(facts({ scheduled_running: true }), null, late).state).toBe("working");
  });

  test("quiet for the stall time is stalled; exactly the stall time is still working", () => {
    expect(inboxLifecycleOf(facts(), null, Date.parse(T0) + INBOX_STALL_MS).state).toBe("working");
    expect(inboxLifecycleOf(facts(), null, Date.parse(T0) + INBOX_STALL_MS + 1).state).toBe("stalled");
    expect(inboxLifecycleOf(facts(), null, Date.parse(T0) + 1000)).toEqual({ state: "working", moved_at: T0 });
    // Plan progress is movement too.
    const stepped = facts({ steps_progress: { at: at(INBOX_STALL_MS - 5) } });
    expect(inboxLifecycleOf(stepped, null, Date.parse(T0) + INBOX_STALL_MS + 1).state).toBe("working");
  });

  test("a stalled mark holds until the thread moves again, then it is working", () => {
    const marked = mark("stalled", at(1000));
    const soon = Date.parse(T0) + 2000;
    expect(inboxLifecycleOf(facts(), marked, soon)).toEqual({ state: "stalled", mark: marked, moved_at: marked.at });
    // New movement after the mark: working again (the mark stays as the row's record until it is cleared).
    const moved = inboxLifecycleOf(facts({ last_at: at(5000) }), marked, Date.parse(T0) + 6000);
    expect(moved.state).toBe("working");
    expect(moved.moved_at).toBe(at(5000));
  });

  test("a working mark keeps a quiet thread from reading stalled only through its own time", () => {
    const marked = mark("working", at(INBOX_STALL_MS));
    // The mark counts as movement: 47 hours after it the thread is still working.
    expect(inboxLifecycleOf(facts(), marked, Date.parse(T0) + INBOX_STALL_MS + 1000).state).toBe("working");
    expect(inboxLifecycleOf(facts(), marked, Date.parse(T0) + 2 * INBOX_STALL_MS + 1).state).toBe("stalled");
  });

  test("an archived thread is finished, or rejected when it was marked so", () => {
    const archived = facts({ resolved_at: at(100) });
    const now = Date.parse(T0) + 10 * INBOX_STALL_MS;
    expect(inboxLifecycleOf(archived, null, now).state).toBe("finished");
    expect(inboxLifecycleOf(archived, mark("finished", at(100)), now).state).toBe("finished");
    expect(inboxLifecycleOf(archived, mark("rejected", at(100)), now)).toMatchObject({ state: "rejected", mark: { state: "rejected" }, moved_at: at(100) });
    // Archived, a working or stalled mark has no say.
    expect(inboxLifecycleOf(archived, mark("stalled", at(100)), now).state).toBe("finished");
    // Archived, a question still open does not make it action.
    expect(inboxLifecycleOf(facts({ resolved_at: at(100), questions: { open: 1 } }), null, now).state).toBe("finished");
  });

  test("a finished mark on a thread that is open again is ignored", () => {
    const stale = mark("finished", at(10));
    const now = Date.parse(T0) + 1000;
    expect(inboxLifecycleOf(facts(), stale, now)).toEqual({ state: "working", moved_at: T0 });
    expect(inboxLifecycleOf(facts({ resolved_at: at(5), back_from_archive: true }), stale, now).state).toBe("working");
    expect(inboxLifecycleOf(facts(), mark("rejected", at(10)), Date.parse(T0) + 3 * INBOX_STALL_MS).state).toBe("stalled");
  });
});
