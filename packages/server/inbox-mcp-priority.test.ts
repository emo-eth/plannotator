/**
 * Thread priority, the agent's side, through send_message's own handler (no server): `priority: true` marks the
 * thread with the person's own mark and `false` takes it out, each with its line and structured value; leaving it
 * out changes nothing; and read_thread carries nothing of it.
 */
import { afterEach, expect, test } from "bun:test";
import fc from "fast-check";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { createInboxMcpServer, type InboxMcpContext } from "./inbox-mcp";
import { applyAgentPriority, INBOX_PRIORITY_IN_TEXT, INBOX_PRIORITY_OUT_TEXT } from "./inbox-mcp-priority";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Result = { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };
type Tool = { handler: (input: Record<string, unknown>, ctx: unknown) => Promise<Result> };

function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-mcp-mark-")));
  roots.push(root);
  const store = InboxStore.open(join(root, "data"));
  const project = store.ensureProject({ name: "api", root: join(root, "api") });
  const context = { store, baseUrl: () => "http://localhost:1/", resolveProject: async () => project } as unknown as InboxMcpContext;
  const tools = (createInboxMcpServer(context) as unknown as { _registeredTools: Record<string, Tool> })._registeredTools;
  const send = async (input: Record<string, unknown>) => {
    const result = await tools.send_message!.handler({ project_path: project.root, agent_session: "ses_review", agent_host: "claude-code", agent_name: "Reviewer", ...input }, {});
    expect(result.isError).toBeUndefined();
    return { text: result.content.map((c) => c.text).join("\n"), structured: result.structuredContent! };
  };
  const marked = (thread: string) => store.priorities().threads.some((entry) => entry.thread_id === thread);
  return { store, project, tools, send, marked };
}

test("true marks the thread and says so; leaving it out changes nothing; false takes it out and says so", async () => {
  const w = world();
  const first = await w.send({ body: "Re-review done: checks green, 2 approvals.", subject: "PR #88: retry policy", priority: true });
  const thread = String(first.structured.thread_id);
  // The thread's link ends the first line; the Priority line opens the next.
  expect(first.text.split("\n")[1]).toStartWith(INBOX_PRIORITY_IN_TEXT.trimStart());
  expect(first.structured.priority).toBe(true);
  expect(w.marked(thread)).toBe(true);

  const update = await w.send({ body: "New push; checks running.", reply_to: thread });
  expect(update.text).not.toContain("Priority");
  expect("priority" in update.structured).toBe(false);
  expect(w.marked(thread)).toBe(true);

  const done = await w.send({ body: "Merged.", reply_to: thread, priority: false });
  expect(done.text.split("\n")[1]).toStartWith(INBOX_PRIORITY_OUT_TEXT.trimStart());
  expect(done.structured.priority).toBe(false);
  expect(w.marked(thread)).toBe(false);
});

test("the agent's mark is the person's own: the person's Remove takes it out, a later true puts it back, and a mark keeps its first time", async () => {
  const w = world();
  const thread = String((await w.send({ body: "Plan v3 is final.", subject: "Plan v3", priority: true })).structured.thread_id);
  const at = w.store.priorities().threads[0]!.at;
  await w.send({ body: "Still final.", reply_to: thread, priority: true });
  expect(w.store.priorities().threads).toEqual([{ thread_id: thread, at, level: 1 }]);

  w.store.setPriority(thread, false);
  expect(w.marked(thread)).toBe(false);
  await w.send({ body: "Rollout added.", reply_to: thread });
  expect(w.marked(thread)).toBe(false);
  await w.send({ body: "Final with rollout.", reply_to: thread, priority: true });
  expect(w.marked(thread)).toBe(true);
});

test("read_thread, one thread or the list, carries nothing of the mark", async () => {
  const w = world();
  const thread = String((await w.send({ body: "Release 2.4 is staged.", subject: "Release 2.4", priority: true })).structured.thread_id);
  const read = await w.tools.read_thread!.handler({ thread_id: thread, agent_session: "ses_review", agent_host: "claude-code" }, {});
  const list = await w.tools.read_thread!.handler({ project_path: w.project.root, agent_session: "ses_review", agent_host: "claude-code" }, {});
  for (const result of [read, list]) {
    const all = JSON.stringify(result);
    expect(all).toContain("Release 2.4");
    expect(all).not.toMatch(/priority/i);
  }
});

test("a level is the agent's first guess: it adds the thread at that level, and never changes a level the thread has", async () => {
  const w = world();
  const levelOf = (thread: string) => w.store.priorities().threads.find((e) => e.thread_id === thread)?.level ?? null;
  const first = await w.send({ body: "Prod deploy is blocked on your call.", subject: "Deploy blocked", priority: 0 });
  const thread = String(first.structured.thread_id);
  expect(levelOf(thread)).toBe(0);
  expect(first.text.split("\n")[1]).toStartWith(`${INBOX_PRIORITY_IN_TEXT.trimStart()} Level P0.`);
  expect(first.structured).toMatchObject({ priority: true, priority_level: 0 });

  // The person sets P2: a later level from the agent leaves it, and says so; `true` leaves it too, silently.
  w.store.setPriorityLevel(thread, 2);
  const again = await w.send({ body: "Still blocked.", reply_to: thread, priority: 0 });
  expect(levelOf(thread)).toBe(2);
  expect(again.text).toContain("It stays P2");
  expect(again.structured).toMatchObject({ priority: true, priority_level: 2, priority_level_kept: true });
  const plain = await w.send({ body: "Still blocked, 2.", reply_to: thread, priority: true });
  expect(levelOf(thread)).toBe(2);
  expect("priority_level_kept" in plain.structured).toBe(false);

  // Out, then a level again: a thread not in Priority takes it.
  await w.send({ body: "Unblocked.", reply_to: thread, priority: false });
  expect(levelOf(thread)).toBeNull();
  await w.send({ body: "Blocked again.", reply_to: thread, priority: 3 });
  expect(levelOf(thread)).toBe(3);
});

test("property: an agent's level never changes the level or the order of a thread already in Priority", () => {
  const w = world();
  const threads = Array.from({ length: 6 }, (_, i) => w.store.sendMessage({ project_id: w.project.id, author: { kind: "agent", host: "claude-code", session: `ses_${i}`, name: "Claude Code" }, body: `Thread ${i}` }).message.thread_id);
  const step = fc.oneof(
    fc.record({ who: fc.constant("person" as const), thread: fc.nat(5), level: fc.constantFrom(0 as const, 1 as const, 2 as const, 3 as const) }),
    fc.record({ who: fc.constant("agent" as const), thread: fc.nat(5), priority: fc.constantFrom<boolean | 0 | 1 | 2 | 3>(true, 0, 1, 2, 3) }),
  );
  fc.assert(
    fc.property(fc.array(step, { maxLength: 30 }), (steps) => {
      for (const t of threads) w.store.setPriority(t, false);
      for (const s of steps) {
        const thread = threads[s.thread]!;
        if (s.who === "person") {
          w.store.setPriorityLevel(thread, s.level);
          continue;
        }
        const before = w.store.priorities().threads.map((e) => [e.thread_id, e.level]);
        const had = before.some(([id]) => id === thread);
        const answer = applyAgentPriority(w.store, thread, s.priority)!;
        const after = w.store.priorities().threads.map((e) => [e.thread_id, e.level]);
        if (had) expect(after).toEqual(before);
        else {
          const want = s.priority === true ? 1 : s.priority;
          expect(after.find(([id]) => id === thread)).toEqual([thread, want]);
          expect(after.filter(([id]) => id !== thread)).toEqual(before);
        }
        expect(answer.on).toBe(true);
      }
    }),
    { numRuns: 150 },
  );
});
