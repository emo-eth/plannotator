/**
 * Move to project… through the Inbox's real door: `POST /api/inbox/threads/:id/project` on a running Inbox (temp data
 * dir, loopback), with the official MCP client as the agent. What can regress: the route skipping a guard the other
 * window writes have (another site, another session's tab, a GET), a missing thread or project being taken, a reply id
 * or a swarm's ghost thread moving, a move that does not change where the row lives.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { inboxToolResultText } from "@plannotator/shared/inbox/connection";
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

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-thread-move-")));
  roots.push(root);
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, "inbox"), { recursive: true });
  setEnv("PLANNOTATOR_DATA_DIR", dataDir);
  setEnv("PLANNOTATOR_RELAY_URL", "http://127.0.0.1:9");
  setEnv("PLANNOTATOR_UPDATE_CHECK", undefined);
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ updateCheck: false }));
  const home = join(root, "home");
  mkdirSync(home);
  const server = await startInboxServer({
    dataDir,
    binaryPath: null,
    phones: false,
    agentEnvironment: createAgentEnvironmentFor({ platform: "linux", homeDir: home, env: {} }),
  });
  servers.push(server);
  const client = new Client({ name: "inbox-thread-move-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
  clients.push(client);
  const alpha = join(root, "alpha");
  const bravo = join(root, "bravo");
  mkdirSync(alpha);
  mkdirSync(bravo);
  const base = `http://127.0.0.1:${server.port}`;
  const post = (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base, ...headers }, body: JSON.stringify({ serverSession: server.serverSession, ...body }) });
  const send = async (project: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
    const result = (await client.callTool({
      name: "send_message",
      arguments: { project_path: project, agent_name: "Claude Code", agent_host: "claude-code", agent_session: "ses_route", subject: "Harbor", ...args },
    })) as { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, any> };
    if (result.isError) throw new Error(result.content[0]!.text);
    return result.structuredContent;
  };
  const rows = async (projectId: string): Promise<string[]> => {
    const list = (await (await fetch(`${base}/api/inbox/threads?project=${projectId}`)).json()) as { sections: { threads: { thread_id: string }[] }[] };
    return list.sections.flatMap((section) => section.threads.map((thread) => thread.thread_id));
  };
  const move = (args: Record<string, unknown>) => client.callTool({ name: "move_thread", arguments: { agent_session: "ses_route", agent_host: "claude-code", ...args } }) as Promise<{
    isError?: boolean;
    content: { text: string }[];
    structuredContent?: Record<string, unknown>;
  }>;
  return { server, client, base, post, send, move, rows, alpha, bravo };
}

describe("POST /api/inbox/threads/:id/project", () => {
  test("moves the thread to the other project and answers the move; a second call writes nothing", async () => {
    const w = await world();
    const sent = await w.send(w.alpha, { thread: "rollback", body: "Step 3 goes before step 2." });
    const target = (await w.send(w.bravo, { body: "Another project's thread." })).project.id as string;
    const path = `/api/inbox/threads/${sent.thread_id}/project`;
    const moved = await w.post(path, { project_id: target });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toEqual({ thread_id: sent.thread_id, from: sent.project.id, to: target, moved: true });
    expect(w.server.store.thread(sent.thread_id)!.project.id).toBe(target);
    expect(await w.rows(target)).toContain(sent.thread_id);
    expect(await w.rows(sent.project.id as string)).not.toContain(sent.thread_id);

    const again = await w.post(path, { project_id: target });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ thread_id: sent.thread_id, from: target, to: target, moved: false });
  });

  test("refuses a missing thread or project, a malformed id, a reply, a ghost thread, a missing project_id, and the window's guards", async () => {
    const w = await world();
    const sent = await w.send(w.alpha, { thread: "rollback", body: "A." });
    const other = await w.send(w.bravo, { body: "B." });
    const target = other.project.id as string;
    const path = `/api/inbox/threads/${sent.thread_id}/project`;
    const missing = "msg_01M8MZMFB6QGC79A3JXQPM1BAD";

    expect((await w.post(`/api/inbox/threads/${missing}/project`, { project_id: target })).status).toBe(404);
    expect((await w.post("/api/inbox/threads/msg_bad/project", { project_id: target })).status).toBe(422);
    const reply = await w.send(w.alpha, { body: "A reply.", reply_to: sent.message_id });
    expect((await w.post(`/api/inbox/threads/${reply.message_id}/project`, { project_id: target })).status).toBe(404);
    const nobody = "prj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const unknownProject = await w.post(path, { project_id: nobody });
    expect(unknownProject.status).toBe(404);
    expect(((await unknownProject.json()) as { code: string }).code).toBe("project_not_found");
    expect((await w.post(path, {})).status).toBe(422);
    expect((await w.post(path, { project_id: "   " })).status).toBe(422);
    // A swarm's ghost thread is reached through its parent only: it moves with it, never alone.
    const ghost = w.server.store.ghostThreadFor(sent.thread_id);
    const ghostRefusal = await w.post(`/api/inbox/threads/${ghost.id}/project`, { project_id: target });
    expect(ghostRefusal.status).toBe(422);
    expect(await ghostRefusal.json()).toMatchObject({ code: "validation_error", error: "A swarm's ghost thread moves with its thread." });
    // The window's guards.
    expect((await w.post(path, { project_id: target }, { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await w.post(path, { project_id: target, serverSession: "an-older-inbox" })).status).toBe(409);
    expect((await fetch(`${w.base}${path}`)).status).toBe(405);
    expect(w.server.store.thread(sent.thread_id)!.project.id).toBe(sent.project.id);
  });
});

describe("move_thread MCP tool", () => {
  test("moves a thread to another project, answers from and to, and moves back with from", async () => {
    const w = await world();
    const sent = await w.send(w.alpha, { thread: "Rollback notes", body: "Step 3 goes before step 2." });
    const other = await w.send(w.bravo, { thread: "Other work", body: "The marlin copy." });

    const moved = await w.move({ thread_id: sent.thread_id, project_id: other.project.id });
    expect(moved.isError).not.toBe(true);
    expect(moved.structuredContent).toEqual({ thread_id: sent.thread_id, from: sent.project.id, to: other.project.id, moved: true });
    expect(moved.content[0]!.text).toBe(`Moved thread ${sent.thread_id} to ${other.project.name}.`);
    expect(await w.rows(other.project.id)).toContain(sent.thread_id);
    expect(await w.rows(sent.project.id)).not.toContain(sent.thread_id);

    expect(inboxToolResultText(moved).text).toContain(sent.project.id);
    const again = await w.move({ thread_id: sent.thread_id, project_id: other.project.id });
    expect(again.structuredContent).toEqual({ thread_id: sent.thread_id, from: other.project.id, to: other.project.id, moved: false });
    expect(again.content[0]!.text).toBe(`Thread ${sent.thread_id} is already in ${other.project.name}. Nothing changed.`);

    const back = await w.move({ thread_id: sent.thread_id, project_id: moved.structuredContent!.from });
    expect(back.structuredContent).toEqual({ thread_id: sent.thread_id, from: other.project.id, to: sent.project.id, moved: true });
    expect(back.content[0]!.text).toBe(`Moved thread ${sent.thread_id} to ${sent.project.name}.`);
    expect(await w.rows(sent.project.id)).toContain(sent.thread_id);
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
    expect(await w.rows(sent.project.id)).toContain(sent.thread_id);

    const tools = await w.client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("move_thread");
  });
});
