/**
 * A thread's lifecycle state through the real doors of a running Inbox (GRO-509): the POST that sets, clears and
 * restores a mark, the validation errors, the state lists with filter, order and counts, the archived list's
 * `?lifecycle=` filter, the rows' own `lifecycle`, `event: lifecycle` to windows, and the agent door's writes as the
 * agent's. What can regress: a mark not archiving, an Undo not restoring the archive, a refusal changing something,
 * a count that follows the filter, and a list that forgets the other projects' threads.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { InboxListRow, InboxListSection } from "@plannotator/core/inbox-types";
import { startInboxServer, type InboxServer } from "./inbox";

type Json = Record<string, any>;

const roots: string[] = [];
const servers: InboxServer[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const server of servers.splice(0)) server.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-lifecycle-")));
  roots.push(root);
  const alpha = join(root, "alpha");
  const bravo = join(root, "bravo");
  mkdirSync(alpha, { recursive: true });
  mkdirSync(bravo, { recursive: true });
  const dataDir = join(root, "data");
  const server = await startInboxServer({ dataDir, binaryPath: null, setAsideDelayMs: 60_000 });
  servers.push(server);
  const client = new Client({ name: "inbox-lifecycle-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
  clients.push(client);
  const send = async (body: string, session: string, folder = alpha) =>
    (
      (await client.callTool({ name: "send_message", arguments: { project_path: folder, agent_session: session, agent_name: "Claude Code", body } })) as {
        structuredContent: { thread_id: string; message_id: string; project: { id: string } };
      }
    ).structuredContent;
  return { root, alpha, bravo, dataDir, server, send };
}

const url = (server: InboxServer, path: string) => `http://127.0.0.1:${server.port}${path}`;
const post = (server: InboxServer, path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  fetch(url(server, path), { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ serverSession: server.serverSession, ...body }) });
const mark = (server: InboxServer, threadId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => post(server, `/api/inbox/threads/${threadId}/lifecycle`, body, headers);
const getJson = async (server: InboxServer, path: string): Promise<{ status: number; body: Json }> => {
  const response = await fetch(url(server, path));
  return { status: response.status, body: (await response.json()) as Json };
};
const rows = async (server: InboxServer, query = "") =>
  ((await (await fetch(url(server, `/api/inbox/threads${query}`))).json()) as { sections: InboxListSection[] }).sections.flatMap((s) => s.threads);
const rowOf = async (server: InboxServer, threadId: string, query = ""): Promise<InboxListRow | undefined> => (await rows(server, query)).find((r) => r.thread_id === threadId);
const ASK = ":::question\nWhich index?\n\n- [ ] Pagefind\n- [ ] Orama\n:::";

describe("a thread's lifecycle over HTTP", () => {
  test("each state: the answer carries before and lifecycle, finished and rejected archive, working and stalled unarchive", async () => {
    const { server, send } = await setup();
    const a = await send("Rate limit work", "ses_a");

    expect((await getJson(server, `/api/inbox/threads/${a.thread_id}/lifecycle`)).body).toMatchObject({ thread_id: a.thread_id, lifecycle: { state: "working" } });

    const finished = await mark(server, a.thread_id, { state: "finished", note: "  shipped " });
    expect(finished.status).toBe(200);
    const done = (await finished.json()) as Json;
    expect(done).toMatchObject({ thread_id: a.thread_id, before: { mark: null, archived: false }, lifecycle: { state: "finished", mark: { state: "finished", by: "person", note: "shipped" } } });
    const archived = (await rowOf(server, a.thread_id, "?archived=include"))!;
    expect(archived.resolved_at).not.toBeNull();
    expect(archived.lifecycle?.state).toBe("finished");

    const rejected = (await (await mark(server, a.thread_id, { state: "rejected" })).json()) as Json;
    expect(rejected.before).toMatchObject({ mark: { state: "finished" }, archived: true });
    expect(rejected.lifecycle.state).toBe("rejected");

    const stalled = (await (await mark(server, a.thread_id, { state: "stalled" })).json()) as Json;
    expect(stalled.before).toMatchObject({ mark: { state: "rejected" }, archived: true });
    expect(stalled.lifecycle).toMatchObject({ state: "stalled", mark: { state: "stalled" } });
    expect((await rowOf(server, a.thread_id))!.lifecycle?.state).toBe("stalled");

    const working = (await (await mark(server, a.thread_id, { state: "working" })).json()) as Json;
    expect(working.lifecycle.state).toBe("working");

    const cleared = (await (await mark(server, a.thread_id, { state: null })).json()) as Json;
    expect(cleared.before.mark).toMatchObject({ state: "working" });
    expect(cleared.lifecycle).toEqual({ state: "working", moved_at: expect.any(String) });
    expect(server.store.lifecycleMarks().size).toBe(0);
  });

  test("a message id in the thread names the thread; a thread waiting on the person reads action whatever its mark", async () => {
    const { server, send } = await setup();
    const a = await send(ASK, "ses_a");
    const byMessage = (await (await mark(server, a.message_id, { state: "stalled" })).json()) as Json;
    expect(byMessage.thread_id).toBe(a.thread_id);
    // The question is open: the thread is action, though the mark stands.
    expect(byMessage.lifecycle).toMatchObject({ state: "action" });
    expect((await rowOf(server, a.thread_id))!.lifecycle?.state).toBe("action");
  });

  test("restore (Undo) puts back the mark and the archive, and answers what it replaced", async () => {
    const { server, send } = await setup();
    const a = await send("Notes", "ses_a");
    await mark(server, a.thread_id, { state: "stalled", note: "later" });
    const before = ((await (await mark(server, a.thread_id, { state: "finished" })).json()) as Json).before;
    expect(before).toMatchObject({ mark: { state: "stalled", note: "later" }, archived: false });
    expect((await rowOf(server, a.thread_id))!.resolved_at).not.toBeNull();

    const undone = (await (await mark(server, a.thread_id, { restore: before })).json()) as Json;
    expect(undone.before).toMatchObject({ mark: { state: "finished" }, archived: true });
    expect(undone.lifecycle).toMatchObject({ state: "stalled", mark: { state: "stalled", note: "later" } });
    expect((await rowOf(server, a.thread_id))!.resolved_at).toBeNull();

    const none = (await (await mark(server, a.thread_id, { restore: { mark: null, archived: false } })).json()) as Json;
    expect(none.lifecycle.mark).toBeUndefined();
  });

  test("refusals name the reason and change nothing", async () => {
    const { server, send } = await setup();
    const a = await send("Notes", "ses_a");
    const refused = async (response: Response) => {
      const body = (await response.json()) as Json;
      return `${response.status} ${body.code}`;
    };
    expect(await refused(await mark(server, a.thread_id, { state: "action" }))).toBe("422 validation_error");
    expect(await refused(await mark(server, a.thread_id, { state: "done" }))).toBe("422 validation_error");
    expect(await refused(await mark(server, a.thread_id, {}))).toBe("422 validation_error");
    expect(await refused(await mark(server, a.thread_id, { state: "finished", restore: { mark: null, archived: false } }))).toBe("422 validation_error");
    expect(await refused(await mark(server, a.thread_id, { restore: { mark: { state: "finished" }, archived: false } }))).toBe("422 validation_error");
    expect(await refused(await mark(server, a.thread_id, { restore: { mark: null, archived: false }, note: "x" }))).toBe("422 validation_error");
    expect(await refused(await mark(server, a.thread_id, { state: "finished", note: 7 }))).toBe("422 validation_error");
    expect(await refused(await mark(server, a.thread_id, { state: "finished" }, { Origin: "https://evil.example" }))).toBe("403 cross_origin");
    expect(await refused(await mark(server, "msg_01K70000000000000000000099", { state: "finished" }))).toBe("404 thread_not_found");
    expect(await refused(await fetch(url(server, "/api/inbox/threads/msg_01K70000000000000000000099/lifecycle")))).toBe("404 thread_not_found");
    expect((await fetch(url(server, `/api/inbox/threads/${a.thread_id}/lifecycle`), { method: "DELETE" })).status).toBe(405);
    // A write from another window session is refused before anything happens.
    const stale = await fetch(url(server, `/api/inbox/threads/${a.thread_id}/lifecycle`), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serverSession: "other", state: "finished" }) });
    expect(stale.status).toBe(409);
    expect((await rowOf(server, a.thread_id))!.lifecycle?.state).toBe("working");
    expect((await rowOf(server, a.thread_id))!.resolved_at).toBeNull();
  });

  test("a newer lifecycle.json refuses the write with lifecycle_newer and archives nothing", async () => {
    const { server, send, dataDir } = await setup();
    const a = await send("Notes", "ses_a");
    writeFileSync(join(dataDir, "inbox", "lifecycle.json"), JSON.stringify({ v: 9, threads: [] }));
    const response = await mark(server, a.thread_id, { state: "finished" });
    expect(response.status).toBe(409);
    expect(((await response.json()) as Json).code).toBe("lifecycle_newer");
    expect((await rowOf(server, a.thread_id))!.resolved_at).toBeNull();
  });

  test("GET /api/inbox/lifecycle: the state filter, the order, the counts over everything, project and limit", async () => {
    const { server, send, bravo } = await setup();
    const asking = await send(ASK, "ses_a");
    const one = await send("One", "ses_b");
    const two = await send("Two", "ses_c");
    const other = await send("Other project", "ses_d", bravo);
    const stalledOne = await send("Stalled one", "ses_e");
    await mark(server, stalledOne.thread_id, { state: "stalled" });
    // Two marks need two distinct millisecond times: the order under test is by the time of the mark.
    await Bun.sleep(5);
    const stalledTwo = await send("Stalled two", "ses_f");
    await mark(server, stalledTwo.thread_id, { state: "stalled" });
    await mark(server, two.thread_id, { state: "finished" });
    await mark(server, other.thread_id, { state: "rejected" });

    const all = (await getJson(server, "/api/inbox/lifecycle")).body;
    expect(all.stall_hours).toBe(48);
    expect(all.counts).toEqual({ action: 1, working: 1, stalled: 2, finished: 1, rejected: 1 });
    expect(all.threads).toHaveLength(6);
    expect(all.threads.map((t: Json) => t.state)).toContain("rejected");

    const working = (await getJson(server, "/api/inbox/lifecycle?state=working")).body;
    expect(working.threads.map((t: Json) => t.thread_id)).toEqual([one.thread_id]);
    // The counts do not follow the filter.
    expect(working.counts).toEqual(all.counts);

    const needs = (await getJson(server, "/api/inbox/lifecycle?state=action,finished")).body;
    expect(needs.threads.map((t: Json) => t.thread_id).sort()).toEqual([asking.thread_id, two.thread_id].sort());
    expect(needs.threads.find((t: Json) => t.thread_id === two.thread_id)).toMatchObject({ state: "finished", mark: { state: "finished" }, open: 0, project: { name: "alpha" } });

    // Stalled alone lists the longest stalled first (the earlier mark).
    const stalled = (await getJson(server, "/api/inbox/lifecycle?state=stalled")).body;
    expect(stalled.threads.map((t: Json) => t.thread_id)).toEqual([stalledOne.thread_id, stalledTwo.thread_id]);

    const inBravo = (await getJson(server, `/api/inbox/lifecycle?project=${other.project.id}`)).body;
    expect(inBravo.threads.map((t: Json) => t.thread_id)).toEqual([other.thread_id]);
    expect(inBravo.counts).toEqual({ action: 0, working: 0, stalled: 0, finished: 0, rejected: 1 });

    expect((await getJson(server, "/api/inbox/lifecycle?limit=2")).body.threads).toHaveLength(2);

    for (const bad of ["?state=nope", "?state=", "?limit=0", "?limit=5000", "?limit=x", "?project=nope"]) {
      const answer = await getJson(server, `/api/inbox/lifecycle${bad}`);
      expect([answer.status, answer.body.code]).toEqual([422, "validation_error"]);
    }
    expect((await getJson(server, "/api/inbox/lifecycle?project=prj_01K70000000000000000000099")).status).toBe(404);
    expect((await fetch(url(server, "/api/inbox/lifecycle"), { method: "POST", body: "{}" })).status).toBe(405);
  });

  test("the archived list's ?lifecycle filter separates finished from rejected and refuses other words", async () => {
    const { server, send } = await setup();
    const a = await send("A", "ses_a");
    const b = await send("B", "ses_b");
    const c = await send("C", "ses_c");
    await mark(server, a.thread_id, { state: "finished" });
    await mark(server, b.thread_id, { state: "rejected" });
    // Archived the ordinary way: finished.
    expect((await post(server, `/api/inbox/messages/${c.thread_id}/resolve`, { resolved: true })).status).toBe(200);

    const ids = async (query: string) => ((await getJson(server, `/api/inbox/threads/archived${query}`)).body.threads as Json[]).map((t) => t.thread_id).sort();
    expect(await ids("")).toEqual([a.thread_id, b.thread_id, c.thread_id].sort());
    expect(await ids("?lifecycle=finished")).toEqual([a.thread_id, c.thread_id].sort());
    expect(await ids("?lifecycle=rejected")).toEqual([b.thread_id]);
    const bad = await getJson(server, "/api/inbox/threads/archived?lifecycle=working");
    expect([bad.status, bad.body.code]).toEqual([422, "validation_error"]);
    // The total follows the filter.
    expect((await getJson(server, "/api/inbox/threads/archived?lifecycle=rejected")).body.total).toBe(1);
  });

  test("the agent door's write is the agent's mark; the window's is the person's; windows hear `event: lifecycle`", async () => {
    const { server, send } = await setup();
    const a = await send("Notes", "ses_a");
    const b = await send("More notes", "ses_b");
    expect(((await (await mark(server, a.thread_id, { state: "stalled" }, { "x-plannotator-reader": "agent" })).json()) as Json).lifecycle.mark.by).toBe("agent");
    expect(((await (await mark(server, b.thread_id, { state: "stalled" })).json()) as Json).lifecycle.mark.by).toBe("person");

    const controller = new AbortController();
    const stream = await fetch(url(server, `/api/inbox/events?cursor=${server.store.cursor()}&window=window-lifecycle-1&permission=granted`), { signal: controller.signal });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: hello")) text += decoder.decode((await reader.read()).value);
    await mark(server, a.thread_id, { state: null });
    // The stream stays open: read until the event arrives (the test's own timeout ends a miss).
    while (!text.includes("event: lifecycle")) text += decoder.decode((await reader.read()).value);
    controller.abort();
    expect(text).toContain("event: lifecycle\ndata: {}");
  });
});
