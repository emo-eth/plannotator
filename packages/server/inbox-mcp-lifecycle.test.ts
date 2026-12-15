/**
 * `thread_state` through the real MCP server on a running Inbox (GRO-509): an agent reads a thread's state, marks it
 * finished, rejected, working or stalled (or clears the mark), and lists threads by state. What can regress: the
 * action not being served, a mark not archiving or unarchiving, the answer losing `before` (the undo), a message id
 * not finding its thread, the agent's mark being taken for the person's, and a refusal being taken for a write.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startInboxServer, type InboxServer } from "./inbox";
import { createAgentEnvironmentFor } from "./inbox-agents";

const roots: string[] = [];
const servers: InboxServer[] = [];
const clients: Client[] = [];
const restoreEnv: (() => void)[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const server of servers.splice(0)) server.stop();
  for (const restore of restoreEnv.splice(0).reverse()) restore();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setEnv(name: string, value: string | undefined): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  restoreEnv.push(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

type Answer = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> };

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-mcp-lifecycle-")));
  roots.push(root);
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, "inbox"), { recursive: true });
  setEnv("PLANNOTATOR_DATA_DIR", dataDir);
  setEnv("PLANNOTATOR_RELAY_URL", "http://127.0.0.1:9");
  setEnv("PLANNOTATOR_UPDATE_CHECK", undefined);
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ updateCheck: false }));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const alpha = join(root, "alpha");
  const bravo = join(root, "bravo");
  mkdirSync(alpha);
  mkdirSync(bravo);

  const server = await startInboxServer({
    dataDir,
    binaryPath: null,
    phones: false,
    agentEnvironment: createAgentEnvironmentFor({ platform: "linux", homeDir: home, env: {} }),
  });
  servers.push(server);

  const client = new Client({ name: "inbox-mcp-lifecycle-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
  clients.push(client);

  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { agent_session: "ses_a", agent_host: "claude-code", ...args } }) as Promise<Answer>;
  const send = async (folder: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
    const result = await call("send_message", { project_path: folder, subject: "Work", ...args });
    if (result.isError) throw new Error(result.content[0]!.text);
    return result.structuredContent!;
  };
  const state = (args: Record<string, unknown>) => call("thread_state", args);
  const refused = async (args: Record<string, unknown>) => {
    const answer = await state(args);
    expect(answer.isError).toBe(true);
    return answer.content[0]!.text;
  };
  return { server, client, alpha, bravo, send, state, refused };
}

describe("thread_state MCP tool", () => {
  test("is served, and reads a thread's state by thread id or by a message id in it", async () => {
    const w = await world();
    expect((await w.client.listTools()).tools.map((tool) => tool.name)).toContain("thread_state");
    const sent = await w.send(w.alpha, { body: "Working on it." });
    const reply = await w.send(w.alpha, { reply_to: sent.message_id, body: "A reply." });

    const read = await w.state({ thread_id: sent.thread_id });
    expect(read.isError).not.toBe(true);
    expect(read.structuredContent).toMatchObject({ thread_id: sent.thread_id, lifecycle: { state: "working" } });
    expect(read.content[0]!.text).toStartWith(`Thread ${sent.thread_id} is working;`);
    expect((await w.state({ thread_id: reply.message_id })).structuredContent!.thread_id).toBe(sent.thread_id);
  });

  test("marks a thread finished, rejected, stalled and working, as the agent's mark, answering before; clear removes it", async () => {
    const w = await world();
    const sent = await w.send(w.alpha, { body: "Done soon." });

    const finished = await w.state({ thread_id: sent.thread_id, state: "finished", note: "  merged  " });
    expect(finished.isError).not.toBe(true);
    expect(finished.structuredContent).toMatchObject({ thread_id: sent.thread_id, before: { mark: null, archived: false }, lifecycle: { state: "finished", mark: { state: "finished", by: "agent", note: "merged" } } });
    expect(finished.content[0]!.text).toContain("marked finished by the agent: merged");
    expect(w.server.store.listRow(sent.thread_id)!.resolved_at).not.toBeNull();

    const rejected = await w.state({ thread_id: sent.thread_id, state: "rejected" });
    expect(rejected.structuredContent!.before).toMatchObject({ mark: { state: "finished" }, archived: true });
    expect(rejected.structuredContent!.lifecycle.state).toBe("rejected");

    const stalled = await w.state({ thread_id: sent.thread_id, state: "stalled", note: "blocked on review" });
    expect(stalled.structuredContent!.before).toMatchObject({ mark: { state: "rejected" }, archived: true });
    expect(stalled.structuredContent!.lifecycle).toMatchObject({ state: "stalled", mark: { note: "blocked on review" } });
    expect(w.server.store.listRow(sent.thread_id)!.resolved_at).toBeNull();

    const working = await w.state({ thread_id: sent.thread_id, state: "working" });
    expect(working.structuredContent!.lifecycle.state).toBe("working");

    const cleared = await w.state({ thread_id: sent.thread_id, state: "clear" });
    expect(cleared.structuredContent!.before.mark).toMatchObject({ state: "working" });
    expect(cleared.structuredContent!.lifecycle.mark).toBeUndefined();
    expect(w.server.store.lifecycleMark(sent.thread_id)).toBeNull();
  });

  test("lists the threads in a state with the counts of every state, by project too", async () => {
    const w = await world();
    const a = await w.send(w.alpha, { body: "A" });
    const b = await w.send(w.alpha, { body: "B" });
    const c = await w.send(w.bravo, { body: "C" });
    await w.state({ thread_id: a.thread_id, state: "stalled" });
    await w.state({ thread_id: c.thread_id, state: "stalled" });
    await w.state({ thread_id: b.thread_id, state: "finished" });

    const stalled = await w.state({ list: "stalled" });
    expect(stalled.isError).not.toBe(true);
    expect(stalled.structuredContent!.counts).toEqual({ action: 0, working: 0, stalled: 2, finished: 1, rejected: 0 });
    expect(stalled.structuredContent!.threads.map((t: { thread_id: string }) => t.thread_id).sort()).toEqual([a.thread_id, c.thread_id].sort());
    expect(stalled.content[0]!.text).toContain("stalled 2");

    const inAlpha = await w.state({ list: "stalled", project_id: a.project.id });
    expect(inAlpha.structuredContent!.threads.map((t: { thread_id: string }) => t.thread_id)).toEqual([a.thread_id]);
    expect((await w.state({ list: "finished" })).structuredContent!.threads.map((t: { thread_id: string }) => t.thread_id)).toEqual([b.thread_id]);
  });

  test("refusals name the reason and change nothing", async () => {
    const w = await world();
    const sent = await w.send(w.alpha, { body: "Stay as is." });
    expect(await w.refused({ thread_id: sent.thread_id, state: "action" })).toStartWith("validation_error: ");
    expect(await w.refused({ thread_id: sent.thread_id, state: "done" })).toStartWith("validation_error: ");
    expect(await w.refused({ thread_id: sent.thread_id, note: "why" })).toStartWith("validation_error: ");
    expect(await w.refused({})).toStartWith("validation_error: ");
    expect(await w.refused({ thread_id: "  " })).toStartWith("validation_error: ");
    expect(await w.refused({ list: "nope" })).toStartWith("validation_error: ");
    expect(await w.refused({ list: "working", thread_id: sent.thread_id })).toStartWith("validation_error: ");
    expect(await w.refused({ project_id: sent.project.id })).toStartWith("validation_error: ");
    expect(await w.refused({ list: "working", project_id: "prj_01K70000000000000000000099" })).toStartWith("project_not_found: ");
    expect(await w.refused({ thread_id: "msg_01M8MZMFB6QGC79A3JXQPM1BAD", state: "finished" })).toStartWith("thread_not_found: ");
    expect(await w.refused({ thread_id: "msg_01M8MZMFB6QGC79A3JXQPM1BAD" })).toStartWith("thread_not_found: ");
    expect(w.server.store.lifecycleMarks().size).toBe(0);
    expect(w.server.store.listRow(sent.thread_id)!.resolved_at).toBeNull();
  });
});
