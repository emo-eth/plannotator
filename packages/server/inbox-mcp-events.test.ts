/**
 * MCP Events (SEP-3415; fork GRO-327) through a running Inbox and a real MCP client: `inbox.reply` is listed, a
 * session's push stream gets exactly one event per reply of the person's (with the card answers), none for another
 * session's threads or for a reply `for_agent` routes elsewhere, and a poll resumes from its cursor without repeats.
 * What can regress: the extension not advertised, an event per log line (deliveries, reads, edits) instead of per
 * reply, routing that ignores `to`/`for_agent`, and a cursor that replays or skips.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as z from "zod";
import { doorCleanups, doorWorld, until } from "../../tests/helpers/inbox-agent-door-world";
import { INBOX_EVENTS_EXTENSION, INBOX_REPLY_EVENT } from "./inbox-mcp-events";

const cleanups = doorCleanups();
afterEach(() => cleanups.run());

const CARD = ["Which runner?", "", ":::question", "Which runner for the nightly build?", "- ARM", "- x86", ":::"].join("\n");
type Notification = { method: string; params: Record<string, any> };

async function world() {
  const w = await doorWorld(cleanups);
  const notes: Notification[] = [];
  w.mcp.fallbackNotificationHandler = async (n) => void notes.push(n as Notification);
  const open = async (args: Record<string, unknown>, cursor: string | null = null) => {
    const ac = new AbortController();
    const done = w.mcp.request({ method: "events/stream", params: { name: INBOX_REPLY_EVENT, arguments: args, cursor, heartbeatMs: 60_000 } } as never, z.any(), { signal: ac.signal, timeout: 120_000 }).catch(() => null);
    cleanups.push(async () => {
      ac.abort();
      await done;
    });
    const id = () => notes.find((n) => n.method === "notifications/events/active" && !seenActive.has(n))!;
    await until(() => !!id());
    const active = id();
    seenActive.add(active);
    const sub = active.params._meta["io.modelcontextprotocol/subscriptionId"];
    return { active, events: () => notes.filter((n) => n.method === "notifications/events/event" && n.params._meta["io.modelcontextprotocol/subscriptionId"] === sub) };
  };
  const seenActive = new Set<Notification>();
  const reply = async (messageId: string, words: string, key: string, questions: { key: string; revision: number }[] = []) =>
    expect((await w.call(`/api/inbox/messages/${messageId}/reply`, { words, idempotency_key: key, questions })).status).toBe(200);
  const poll = (args: Record<string, unknown>, cursor: string | null) =>
    w.mcp.request({ method: "events/poll", params: { name: INBOX_REPLY_EVENT, arguments: args, cursor } } as never, z.any()) as Promise<Record<string, any>>;
  return { w, notes, open, reply, poll };
}

describe("MCP Events: inbox.reply", () => {
  test("is advertised and listed with push and poll", async () => {
    const { w } = await world();
    expect(w.mcp.getServerCapabilities()?.extensions).toHaveProperty([INBOX_EVENTS_EXTENSION]);
    const list = (await w.mcp.request({ method: "events/list", params: {} } as never, z.any())) as Record<string, any>;
    expect(list.events.map((e: { name: string; delivery: string[] }) => [e.name, e.delivery])).toEqual([[INBOX_REPLY_EVENT, ["push", "poll"]]]);
  });

  test("a push stream gets one event per reply to its session, with the card answers; none for another session", async () => {
    const { w, open, reply } = await world();
    const mine = await open({ agent_session: "ses-pi" });
    const other = await open({ agent_session: "ses-other" });
    const asked = await w.localSend({ body: CARD, reply_to: w.local.message_id });
    const theirs = await w.mcp.callTool({ name: "send_message", arguments: { agent_session: "ses-other", agent_host: "pi", body: "Other work.", project_path: w.project, subject: "Other" } });
    const theirsId = String(theirs.structuredContent?.message_id);

    const message = (await w.thread(asked.thread_id)).messages.find((m) => m.id === asked.message_id)!;
    const q = message.questions![0]!;
    expect(
      (await w.call(`/api/inbox/messages/${asked.message_id}/picks`, { questions: [{ key: q.key, revision: q.revision, answer: { v: 1, key: q.key, kind: "single", prompt: q.prompt, selected: ["x86"] } }] })).status,
    ).toBe(200);
    await reply(asked.message_id, "Use x86.", "r1", [{ key: q.key, revision: q.revision + 1 }]);
    await reply(asked.message_id, "Use x86.", "r1", [{ key: q.key, revision: q.revision + 1 }]); // a retried Send: same reply
    await reply(theirsId, "For the other one.", "r2");

    await until(() => mine.events().length >= 1 && other.events().length >= 1);
    // Reads and deliveries write more lines for the same reply; none is an event. Barrier: a later reply's event comes
    // after any wrong one on the same ordered stream.
    await w.call(`/api/inbox/threads/${asked.thread_id}`);
    const later = await w.localSend({ body: "Read it.", reply_to: asked.message_id });
    await reply(later.message_id, "Barrier.", "r3");
    await until(() => mine.events().length >= 2);

    expect(mine.events()).toHaveLength(2);
    expect(mine.events()[1]!.params.data.reply_to).toBe(later.message_id);
    const event = mine.events()[0]!.params;
    const sent = (await w.thread(asked.thread_id)).messages.find((m) => m.author.kind === "person" && m.reply_to === asked.message_id)!;
    expect(event).toMatchObject({ eventId: sent.id, name: INBOX_REPLY_EVENT, data: { thread_id: asked.thread_id, message_id: sent.id, reply_to: asked.message_id, agent_session: "ses-pi" } });
    expect(event.data.text).toContain("Use x86.");
    expect(event.data.answers).toEqual([expect.objectContaining({ key: q.key, selected: ["x86"] })]);
    expect(typeof event.cursor).toBe("string");
    expect(other.events().map((n) => n.params.data.text)).toEqual([expect.stringContaining("For the other one.")]);
  });

  test("a reply for_agent routes to another agent reaches that agent's subscription only", async () => {
    const { w, open, reply } = await world();
    const a = await w.pair("grok-bot", "Planner");
    const b = await w.pair("grok-bot", "Builder");
    const sa = await open({ agent_session: a.agent.session });
    const sb = await open({ agent_session: b.agent.session });
    const asked = await w.door(a.pairing.token, "send_message", { project: "ledger", subject: "Deploy", body: "Ready?", for_agent: "builder" });
    expect(asked.error).toBeNull();
    await reply(String(asked.result!.structuredContent!.message_id), "Go.", "fa-1");
    await until(() => sb.events().length === 1);
    // Barrier: Planner's own reply arrives after any wrongly routed one.
    const own = await w.door(a.pairing.token, "send_message", { project: "ledger", subject: "Mine", body: "Mine?" });
    await reply(String(own.result!.structuredContent!.message_id), "Yours.", "fa-2");
    await until(() => sa.events().length >= 1);
    expect(sa.events().map((n) => n.params.data.text)).toEqual([expect.stringContaining("Yours.")]);
    expect(sb.events()[0]!.params.data.agent_session).toBe(b.agent.session);
  });

  test("a stream that resumes from a cursor replays what it missed, once; thread_id narrows it", async () => {
    const { w, open, reply } = await world();
    const first = await open({ agent_session: "ses-pi" });
    const start = first.active.params.cursor as string;
    const one = await w.localSend({ body: "One?", reply_to: w.local.message_id });
    const two = await w.localSend({ body: "Two?", subject: "Second", project_path: w.project, thread: "second" });
    await reply(one.message_id, "First answer.", "c1");
    await reply(two.message_id, "Second answer.", "c2");
    await until(() => first.events().length === 2);

    const resumed = await open({ agent_session: "ses-pi" }, start);
    await until(() => resumed.events().length === 2);
    expect(resumed.events().map((n) => n.params.eventId)).toEqual(first.events().map((n) => n.params.eventId));
    const narrowed = await open({ agent_session: "ses-pi", thread_id: two.thread_id }, start);
    await until(() => narrowed.events().length === 1);
    expect(narrowed.events()[0]!.params.data.thread_id).toBe(two.thread_id);
  });

  test("poll: a null cursor starts now; the next poll gets the reply once, then nothing", async () => {
    const { w, reply, poll } = await world();
    const args = { agent_session: "ses-pi" };
    const start = await poll(args, null);
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false });
    const asked = await w.localSend({ body: "Ship it?", reply_to: w.local.message_id });
    await reply(asked.message_id, "Yes.", "p1");
    const got = await poll(args, start.cursor);
    expect(got.events.map((e: { data: { reply_to: string } }) => e.data.reply_to)).toEqual([asked.message_id]);
    expect((await poll(args, got.cursor)).events).toEqual([]);
    expect((await poll({ agent_session: "ses-other" }, start.cursor)).events).toEqual([]);
  });

  test("refuses an unknown event, bad arguments and a foreign cursor", async () => {
    const { w, poll } = await world();
    await expect(w.mcp.request({ method: "events/poll", params: { name: "inbox.nope", arguments: { agent_session: "x" }, cursor: null } } as never, z.any())).rejects.toMatchObject({ code: -32023 });
    await expect(poll({}, null)).rejects.toMatchObject({ code: -32602 });
    await expect(poll({ agent_session: "x" }, "abc")).rejects.toMatchObject({ code: -32602 });
  });
});
