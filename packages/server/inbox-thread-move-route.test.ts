/**
 * Move to project… through the Inbox's real door: `POST /api/inbox/threads/:id/project` on a running Inbox (temp data
 * dir, loopback), with the official MCP client as the agent. What can regress: the route skipping a guard the other
 * window writes have (another site, another session's tab, a GET), a missing thread or project being taken, a reply id
 * or a swarm's ghost thread moving, a move that does not change where the row lives, and, after a move, a reply waking
 * another cloud agent than the one that asked (a reply wakes its asker; GRO-480 took project-owner routing out).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { InboxProject } from "@plannotator/core/inbox-types";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { startInboxServer, type InboxServer } from "./inbox";
import { createAgentEnvironmentFor } from "./inbox-agents";
import { createInboxCloudAgents, type InboxCloudAgent } from "./inbox-cloud-agents";
import { createInboxCloudWake } from "./inbox-cloud-wake";

const roots: string[] = [];
const servers: InboxServer[] = [];
const clients: Client[] = [];
const restoreEnv: (() => void)[] = [];
const cleanup: (() => void)[] = [];

afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) undo();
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
  return { server, client, base, post, send, rows, alpha, bravo };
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

/** A store in a temp data dir, cloud agents paired on it, and (on `start`) a wake with a fake webhook (no network). */
function wakeWorld() {
  const root = mkdtempSync(join(tmpdir(), "plannotator-inbox-move-wake-"));
  roots.push(root);
  const dataDir = join(root, "data");
  const store = InboxStore.open(dataDir);
  const agents = createInboxCloudAgents({ store, dataDir });
  const project = (name: string): InboxProject => store.ensureProject({ name, root: join(root, name) });
  const pair = async (name: string): Promise<InboxCloudAgent> => (await agents.pair({ name, preset: "other", url: `https://hooks.example.invalid/${name}`, key: "test-key" })).agent;
  const authored = (agent: InboxCloudAgent) => ({ kind: "agent" as const, host: "cloud", session: agent.session, name: agent.name });
  const woken: string[] = [];
  const start = () => {
    const fakeFetch = (async (url: string) => {
      woken.push(new URL(url).pathname.slice(1));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const wake = createInboxCloudWake({ store, agents, pin: () => {}, threadUrl: (id) => `http://127.0.0.1:1/#thread=${id}`, fetch: fakeFetch, gapMs: 0, now: () => Date.now(), log: () => {} });
    cleanup.push(() => wake.stop());
    return wake;
  };
  return { store, agents, project, pair, authored, woken, start };
}

describe("a moved thread's cloud wake", () => {
  test("a person's reply after the move wakes the agent that asked, not another agent in the new project", async () => {
    const w = wakeWorld();
    const alpha = await w.pair("alphabot");
    const bravo = await w.pair("bravobot");
    const from = w.project("alpha");
    const to = w.project("bravo");
    w.store.sendMessage({ project_id: to.id, author: w.authored(bravo), subject: "Other work", body: "In bravo." });
    const asked = w.store.sendMessage({ project_id: from.id, author: w.authored(alpha), subject: "Status", body: "Shipped it." }).message;
    expect(w.store.moveThread(asked.thread_id, to.id).moved).toBe(true);

    const wake = w.start();
    const reply = w.store.sendReply(asked.id, { idempotency_key: "after-the-move", words: "After the move." }).reply;
    await wake.sweep();
    await wake.sweep();
    // Only the asker hears, however often the sweep runs.
    expect(new Set(w.woken)).toEqual(new Set(["alphabot"]));
    expect(w.store.message(reply.id)!.cloud_wake).toMatchObject({ state: "started", name: "alphabot" });
  });
});
