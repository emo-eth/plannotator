/**
 * `move_thread` through the real MCP server on a running Inbox: an agent moves one thread to another project and back
 * with the `from` the answer carries, and refusals name the reason. What can regress: the action not being served,
 * the answer losing `from` (the undo), a message id not finding its thread, and a refusal being taken for a move.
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-mcp-move-")));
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

  const client = new Client({ name: "inbox-mcp-move-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
  clients.push(client);

  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { agent_session: "ses_a", agent_host: "claude-code", ...args } }) as Promise<Answer>;

  const send = async (folder: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
    const result = await call("send_message", { project_path: folder, subject: "Work", ...args });
    if (result.isError) throw new Error(result.content[0]!.text);
    return result.structuredContent!;
  };

  const move = (args: Record<string, unknown>) => call("move_thread", args);

  return { root, server, client, alpha, bravo, send, move, base: `http://127.0.0.1:${server.port}` };
}

const listedIn = async (base: string, project: string): Promise<string[]> =>
  ((await (await fetch(`${base}/api/inbox/threads?project=${project}`)).json()) as { sections: { threads: { thread_id: string }[] }[] }).sections.flatMap((section) => section.threads.map((row) => row.thread_id));

describe("move_thread MCP tool", () => {
  test("moves a thread to another project, answers from and to, and moves back with from", async () => {
    const w = await world();
    const sent = await w.send(w.alpha, { thread: "Rollback notes", body: "Step 3 goes before step 2." });
    const other = await w.send(w.bravo, { thread: "Other work", body: "The marlin copy." });

    const moved = await w.move({ thread_id: sent.thread_id, project_id: other.project.id });
    expect(moved.isError).not.toBe(true);
    expect(moved.structuredContent).toEqual({ thread_id: sent.thread_id, from: sent.project.id, to: other.project.id, moved: true });
    expect(moved.content[0]!.text).toBe(`Moved thread ${sent.thread_id} to ${other.project.name}.`);
    expect(await listedIn(w.base, other.project.id)).toContain(sent.thread_id);
    expect(await listedIn(w.base, sent.project.id)).not.toContain(sent.thread_id);

    const again = await w.move({ thread_id: sent.thread_id, project_id: other.project.id });
    expect(again.structuredContent).toEqual({ thread_id: sent.thread_id, from: other.project.id, to: other.project.id, moved: false });
    expect(again.content[0]!.text).toBe(`Thread ${sent.thread_id} is already in ${other.project.name}. Nothing changed.`);

    const back = await w.move({ thread_id: sent.thread_id, project_id: moved.structuredContent!.from });
    expect(back.structuredContent).toEqual({ thread_id: sent.thread_id, from: other.project.id, to: sent.project.id, moved: true });
    expect(back.content[0]!.text).toBe(`Moved thread ${sent.thread_id} to ${sent.project.name}.`);
    expect(await listedIn(w.base, sent.project.id)).toContain(sent.thread_id);
  });

  test("a message id in the thread moves the thread it belongs to", async () => {
    const w = await world();
    const sent = await w.send(w.alpha, { thread: "Notes", body: "The root." });
    const other = await w.send(w.bravo, { body: "Elsewhere." });
    const reply = await w.send(w.alpha, { reply_to: sent.message_id, body: "A reply." });
    const moved = await w.move({ thread_id: reply.message_id, project_id: other.project.id });
    expect(moved.isError).not.toBe(true);
    expect(moved.structuredContent).toMatchObject({ thread_id: sent.thread_id, from: sent.project.id, to: other.project.id, moved: true });
  });

  test("refusals name the reason and change nothing", async () => {
    const w = await world();
    const sent = await w.send(w.alpha, { thread: "Stay here", body: "Not going anywhere." });
    const unknownProject = "prj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const refused = async (args: Record<string, unknown>) => {
      const answer = await w.move(args);
      expect(answer.isError).toBe(true);
      return answer.content[0]!.text;
    };
    expect(await refused({ thread_id: sent.thread_id, project_id: unknownProject })).toStartWith("project_not_found: ");
    expect(await refused({ thread_id: "msg_01M8MZMFB6QGC79A3JXQPM1BAD", project_id: unknownProject })).toStartWith("thread_not_found: ");
    expect(await refused({ thread_id: sent.thread_id, project_id: "  " })).toStartWith("validation_error: ");
    expect(await listedIn(w.base, sent.project.id)).toContain(sent.thread_id);

    const tools = await w.client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("move_thread");
  });
});
