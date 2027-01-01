/**
 * Who archived a thread (GRO-573), on a real Inbox (temp data dir, loopback) with the official MCP client: the
 * window's Archive records the person, an agent's resolve_message records the agent by the name its session wrote
 * under, Unarchive clears it, and read_thread (text and JSON) says "Archived <time> by <who>", with "by unknown" for a
 * record written before resolved_by existed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { startInboxServer, type InboxServer } from "./inbox";

const roots: string[] = [];
const servers: InboxServer[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const server of servers.splice(0)) server.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Answer = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> };

async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-archived-by-")));
  roots.push(root);
  const project = join(root, "billing");
  mkdirSync(project, { recursive: true });
  const server = await startInboxServer({ dataDir: join(root, "data") });
  servers.push(server);
  const client = new Client({ name: "inbox-archived-by-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Answer;
  const send = async (subject: string) => {
    const sent = await call("send_message", { project_path: project, agent_session: "ses_arch", agent_name: "compass", subject, body: "A note." });
    return String(sent.structuredContent!.thread_id);
  };
  const windowResolve = async (threadId: string, resolved: boolean) => {
    const res = await fetch(`http://127.0.0.1:${server.port}/api/inbox/messages/${threadId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serverSession: server.serverSession, resolved }),
    });
    expect(res.status).toBe(200);
  };
  const read = async (threadId: string) => {
    const answer = await call("read_thread", { message_id: threadId, agent_session: "ses_reader" });
    expect(answer.isError ?? false).toBe(false);
    return { text: answer.content.map((c) => c.text).join("\n"), json: answer.structuredContent! };
  };
  const ask = async (subject: string) => {
    const sent = await call("send_message", { project_path: project, agent_session: "ses_arch", agent_name: "compass", subject, body: ":::question\nWhich?\n\n- [ ] Yes\n- [ ] No\n:::" });
    return String(sent.structuredContent!.thread_id);
  };
  return { root, server, call, send, ask, windowResolve, read };
}

describe("who archived a thread", () => {
  test("the window's Archive records the person; read_thread says so; Unarchive clears it", async () => {
    const { server, send, windowResolve, read } = await setup();
    const thread = await send("Window archive");
    await windowResolve(thread, true);
    expect(server.store.message(thread)!.resolved_by).toEqual({ kind: "person" });
    const archived = await read(thread);
    expect(archived.text).toMatch(/, archived\./);
    expect(archived.text).toMatch(/Archived .+ by the person/);
    expect(archived.text).not.toMatch(/Resolved /);
    expect(archived.json.thread.resolved_by).toEqual({ kind: "person" });

    await windowResolve(thread, false);
    expect(server.store.message(thread)!.resolved_by).toBeUndefined();
    const open = await read(thread);
    expect(open.text).not.toMatch(/Archived /);
    expect(open.json.thread.resolved_by).toBeUndefined();
  });

  test("an agent's resolve_message with moved_to archives it under the name its session wrote under", async () => {
    const { server, call, send, ask, read } = await setup();
    const thread = await send("Agent archive");
    const brief = await ask("Brief");
    const answer = await call("resolve_message", { message_id: thread, agent_session: "ses_arch", moved_to: brief });
    expect(answer.isError ?? false).toBe(false);
    expect(server.store.message(thread)!.resolved_by).toEqual({ kind: "agent", name: "compass", session: "ses_arch" });
    const archived = await read(thread);
    expect(archived.text).toMatch(/Archived .+ by agent compass/);
    expect(archived.json.thread.resolved_by).toMatchObject({ kind: "agent", name: "compass" });
  });

  test("an agent with no session or name still reads as an agent, not the person", async () => {
    const { server, send, read } = await setup();
    const thread = await send("Anonymous archive");
    server.store.resolveThread(thread, true, { kind: "agent", name: null, session: null });
    expect(server.store.message(thread)!.resolved_by).toEqual({ kind: "agent", name: null, session: null });
    expect((await read(thread)).text).toMatch(/Archived .+ by an agent/);
  });

  test("a record archived before resolved_by existed reads 'by unknown' after a reload", async () => {
    const { root, send, read, server, windowResolve } = await setup();
    const thread = await send("Old archive");
    await windowResolve(thread, true);
    // The archive line as an older Inbox wrote it: resolved_at set, no resolved_by.
    const file = new Bun.Glob("**/messages.jsonl").scanSync({ cwd: join(root, "data"), absolute: true }).next().value as string;
    writeFileSync(file, readFileSync(file, "utf8").replaceAll(',"resolved_by":{"kind":"person"}', ""));
    server.store.reload();
    expect(server.store.message(thread)!.resolved_by).toBeUndefined();
    const archived = await read(thread);
    expect(archived.text).toMatch(/Archived .+ by unknown/);
    expect(archived.json.thread.resolved_by).toBeNull();
  });
});

describe("the store", () => {
  test("a person's archive of an agent-archived thread keeps the first archiver; unarchive then re-archive replaces it", () => {
    const dir = mkdtempSync(join(tmpdir(), "plannotator-inbox-archived-by-store-"));
    roots.push(dir);
    const store = InboxStore.open(dir);
    const project = store.ensureProject({ name: "p", root: "/work/p" });
    const { message } = store.sendMessage({ project_id: project.id, author: { kind: "agent", host: null, session: "s", name: "pit" }, subject: "x", body: "y" });
    store.resolveThread(message.id, true, { kind: "agent", name: "pit", session: "s" });
    store.resolveThread(message.id, true, "person");
    expect(store.message(message.id)!.resolved_by).toEqual({ kind: "agent", name: "pit", session: "s" });
    store.resolveThread(message.id, false, "person");
    store.resolveThread(message.id, true, "person");
    expect(store.message(message.id)!.resolved_by).toEqual({ kind: "person" });
    // Replayed from disk, the same.
    expect(InboxStore.open(dir).message(message.id)!.resolved_by).toEqual({ kind: "person" });
  });
});
