import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { InboxCloudAgentView } from "@plannotator/core/inbox-cloud";
import { startInboxServer, type InboxServer } from "./inbox";

const PI = "018f8f9b-a5ff-78ef-8043-a21b00000001";
const PRIVATE = "The launch code is 4471.";
const CARD = ":::question\nWhich port?\n\n- [ ] 80\n- [ ] 8080\n:::";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const until = async (check: () => boolean | Promise<boolean>, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
};

type State = "attempted" | "unknown" | "refused";
type Sent = { op: string; input: Record<string, string> };

/** Ranch's Wrangler as its wire contract says: one record for each id, answered again. */
function fakeWrangler(root: string) {
  const socket = join(root, "w.sock");
  const receipts = new Map<string, { id: string; state: State; detail?: string }>();
  const world = { socket, sends: [] as Sent[], raw: [] as string[], receiptsAsked: 0, workers: [] as object[], answer: "attempted" as State, drop: false };
  const server = Bun.serve({
    unix: socket,
    async fetch(req) {
      const op = new URL(req.url).pathname.slice(1);
      const text = await req.text();
      world.raw.push(text);
      const input = JSON.parse(text) as Record<string, string>;
      if (op === "workers") return Response.json(world.workers);
      if (op === "external_receipt") world.receiptsAsked++;
      if (op === "external_receipt") return world.drop ? new Response("no", { status: 500 }) : Response.json(receipts.get(input.id!) ?? null);
      const known = receipts.get(input.id!);
      if (known) return Response.json(known);
      world.sends.push({ op, input });
      receipts.set(input.id!, { id: input.id!, state: world.answer });
      return world.drop ? new Response("no", { status: 500 }) : Response.json(receipts.get(input.id!));
    },
  });
  cleanups.push(() => server.stop(true));
  return world;
}

function webhook() {
  const seen: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      seen.push((await req.json()) as Record<string, unknown>);
      return Response.json({ type: "routine_fire" });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/fire`, seen };
}

function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pn-wr-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "ledger"));
  return root;
}

async function world(root: string, wrangler?: { socket: string } | false) {
  const server: InboxServer = await startInboxServer({ dataDir: join(root, "data"), ...(wrangler === undefined ? {} : { wrangler }), cloudWake: { gapMs: 50, retryMs: 100, timeoutMs: 2_000, log: () => {} } });
  let stopped = false;
  const stop = async () => {
    if (!stopped) await server.stop();
    stopped = true;
  };
  cleanups.push(stop);
  const base = `http://127.0.0.1:${server.port}`;
  const call = async (path: string, body: object, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
  };
  const ask = async (body: string) => {
    const client = new Client({ name: "wrangler-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const sent = await client.callTool({ name: "send_message", arguments: { body, project_path: join(root, "ledger"), agent_session: PI, agent_host: "pi" } });
    await client.close();
    if (sent.isError) throw new Error(JSON.stringify(sent.content));
    return (sent.structuredContent as { message_id: string }).message_id;
  };
  const reply = async (id: string, words: string, key: string) => {
    const answer = await call(`/api/inbox/messages/${id}/reply`, { words, idempotency_key: key });
    expect(answer.status).toBe(200);
    return answer.json.reply.id as string;
  };
  const poll = async (waitMs = 0) => {
    const answer = await call("/api/inbox/bridge/poll", { session: PI, host: "pi", waitMs, tags: true }, { Authorization: `Bearer ${server.token}` });
    expect(answer.status).toBe(200);
    return (answer.json.commands as { id: string }[]).map((one) => one.id);
  };
  const pair = async (url: string, preset = "claude-routine") =>
    (await call("/api/inbox/cloud-agents", { name: "Nightly fixer", preset, url, key: "Bearer sk-ant-oat01-SECRETKEY0123456789" })).json.agent as InboxCloudAgentView;
  const message = async (session: string, body: string) =>
    (await call("/api/inbox/messages", { serverSession: server.serverSession, to: { session }, body, idempotency_key: "c1" })).json.message.id as string;
  return { server, stop, call, ask, reply, poll, pair, message };
}

const idle = { kind: "omp", session: `omp:${PI}`, pane: "p1", ticket: "GRO-1", state: "idle" };

describe("without the switch", () => {
  test("a reply goes to the session's poll, a cloud wake to its webhook, and Corral's route does not exist", async () => {
    const root = scratch();
    const hook = webhook();
    const w = await world(root, false);
    const asked = await w.ask("The port is open.");
    const replied = await w.reply(asked, PRIVATE, "r1");
    expect(await w.poll()).toEqual([replied]);
    const agent = await w.pair(hook.url);
    await w.message(agent.session, "Fix the login test.");
    await until(() => hook.seen.length === 1);
    expect(JSON.stringify(hook.seen[0])).toContain("Fix the login test.");
    expect((await w.call(`/api/inbox/wrangler/messages/${asked}/reply`, { idempotency_key: "inbox:a1", words: "x", target: { host: "pi", session: PI, revision: null } })).status).toBe(404);
  });
});

describe("a Pi or Oh My Pi session", () => {
  test("Wrangler gets one pointer without the person's words; the poll never hands the reply out too, after a restart either", async () => {
    const root = scratch();
    const wrangler = fakeWrangler(root);
    wrangler.workers = [idle];
    const w = await world(root, wrangler);
    const replied = await w.reply(await w.ask("The port is open."), PRIVATE, "r1");
    expect(await w.poll()).toEqual([]);
    await until(() => !!w.server.store.message(replied)?.delivery);
    expect(wrangler.sends).toHaveLength(1);
    expect(wrangler.sends[0]).toMatchObject({ op: "worker_send", input: { id: `plannotator:${replied}:${PI}`, session: `omp:${PI}`, pane: "p1", action: "wake" } });
    expect(wrangler.sends[0]!.input.text).toContain(replied);
    expect(wrangler.raw.join("\n")).not.toContain("4471");
    await w.stop();
    const again = await world(root, wrangler);
    expect(await again.poll()).toEqual([]);
    expect(wrangler.sends).toHaveLength(1);
  });

  test("an answer that got lost is settled by the record after a restart, never by a second send", async () => {
    const root = scratch();
    const wrangler = fakeWrangler(root);
    wrangler.workers = [idle];
    wrangler.drop = true;
    const w = await world(root, wrangler);
    const replied = await w.reply(await w.ask("The port is open."), PRIVATE, "r1");
    await w.poll();
    await until(() => wrangler.receiptsAsked === 1);
    expect(await w.poll()).toEqual([]);
    expect(w.server.store.message(replied)?.delivery).toBeFalsy();
    await w.stop();
    wrangler.drop = false;
    const again = await world(root, wrangler);
    expect(await again.poll()).toEqual([]);
    await until(() => !!again.server.store.message(replied)?.delivery);
    expect(wrangler.sends).toHaveLength(1);
  });

  test("one Wrangler may have sent goes to nobody again", async () => {
    const root = scratch();
    const wrangler = fakeWrangler(root);
    wrangler.workers = [idle];
    wrangler.answer = "unknown";
    const w = await world(root, wrangler);
    const replied = await w.reply(await w.ask("The port is open."), PRIVATE, "r1");
    await w.poll();
    await until(() => existsSync(join(w.server.store.dir, "claims", `${replied}.${PI}`, "reported")));
    expect(await w.poll()).toEqual([]);
    expect(w.server.store.message(replied)?.delivery).toBeFalsy();
    expect(wrangler.sends).toHaveLength(1);
  });

  for (const [name, set] of [
    ["not running", null],
    ["without that session", { workers: [] as object[], answer: "attempted" as State }],
    ["that refuses", { workers: [idle] as object[], answer: "refused" as State }],
  ] as const) {
    test(`Wrangler ${name}: the held poll gets the reply`, async () => {
      const root = scratch();
      const wrangler = set ? Object.assign(fakeWrangler(root), set) : { socket: join(root, "none.sock") };
      const w = await world(root, wrangler);
      const replied = await w.reply(await w.ask("The port is open."), PRIVATE, "r1");
      expect(await w.poll(5_000)).toEqual([replied]);
    });
  }
});

describe("a cloud agent", () => {
  test("Wrangler gets the pointer in place of the webhook, and Send a test goes the same way", async () => {
    const root = scratch();
    const wrangler = fakeWrangler(root);
    const hook = webhook();
    const w = await world(root, wrangler);
    const agent = await w.pair(hook.url);
    const sent = await w.message(agent.session, PRIVATE);
    await until(() => w.server.store.message(sent)?.cloud_wake?.state === "started");
    expect(wrangler.sends).toHaveLength(1);
    expect(wrangler.sends[0]).toMatchObject({ op: "cloud_wake", input: { id: `plannotator:${sent}:${agent.session}`, bot: "Nightly fixer", session: agent.session, source: "plannotator", kind: "done" } });
    expect(wrangler.raw.join("\n")).not.toContain("4471");
    expect(wrangler.raw.join("\n")).not.toContain("SECRETKEY");
    const tested = await w.call(`/api/inbox/cloud-agents/${agent.session}/test`, { serverSession: w.server.serverSession });
    expect(tested.json.test).toMatchObject({ started: true });
    expect(wrangler.sends).toHaveLength(2);
    expect(hook.seen).toHaveLength(0);
  });

  test("a preset Wrangler cannot wake keeps its webhook", async () => {
    const root = scratch();
    const wrangler = fakeWrangler(root);
    const hook = webhook();
    const w = await world(root, wrangler);
    const agent = await w.pair(hook.url, "devin");
    await w.message(agent.session, "Fix the login test.");
    await until(() => hook.seen.length === 1);
    expect(wrangler.sends).toHaveLength(0);
  });

  test("a wake whose answer got lost is asked for again under the same id and sent once", async () => {
    const root = scratch();
    const wrangler = fakeWrangler(root);
    wrangler.drop = true;
    const w = await world(root, wrangler);
    const agent = await w.pair(webhook().url);
    const sent = await w.message(agent.session, "Fix the login test.");
    await until(() => w.server.store.message(sent)?.cloud_wake?.state === "retrying");
    wrangler.drop = false;
    await until(() => w.server.store.message(sent)?.cloud_wake?.state === "started");
    expect(wrangler.sends).toHaveLength(1);
  });
});

describe("what Corral sends on", () => {
  const on = async () => {
    const root = scratch();
    return world(root, fakeWrangler(root));
  };
  const target = (revision: number | null = null) => ({ host: "pi", session: PI, revision });

  test("an answer goes in once, for the agent and the card revision on Corral's copy only", async () => {
    const w = await on();
    const asked = await w.ask(`Pick.\n\n${CARD}`);
    const { key, revision, kind, prompt } = w.server.store.questionsOf(asked)[0]!;
    const path = `/api/inbox/wrangler/messages/${asked}/reply`;
    const answer = { key, revision, answer: { v: 1, key, kind, prompt, selected: [], text: "8080" } };
    expect((await w.call(path, { idempotency_key: "inbox:a1", target: { ...target(revision), session: "other" }, questions: [answer] })).json.code).toBe("session_not_live");
    expect((await w.call(path, { idempotency_key: "inbox:a1", target: target(revision + 1), questions: [{ ...answer, revision: revision + 1 }] })).json.code).toBe("question_revision_conflict");
    expect(w.server.store.thread(asked)!.messages).toHaveLength(1);
    expect(await w.call(path, { idempotency_key: "inbox:a1", target: target(revision), questions: [answer] })).toMatchObject({ status: 200, json: { wrangler: "inbox:a1", replayed: false } });
    expect(await w.call(path, { idempotency_key: "inbox:a1", target: target(revision), questions: [answer] })).toMatchObject({ status: 200, json: { wrangler: "inbox:a1", replayed: true } });
    expect(w.server.store.thread(asked)!.messages).toHaveLength(2);
    expect(w.server.store.questionsOf(asked)[0]!.state).toBe("sent");
  });

  test("a browser page and a forwarded request are refused, and only unarchive goes through resolve", async () => {
    const w = await on();
    const asked = await w.ask("The port is open.");
    const path = `/api/inbox/wrangler/messages/${asked}`;
    const body = { idempotency_key: "inbox:a1", words: "8080", target: target() };
    expect((await w.call(`${path}/reply`, body, { Origin: `http://127.0.0.1:${w.server.port}` })).status).toBe(403);
    expect((await w.call(`${path}/reply`, body, { "X-Forwarded-For": "100.64.0.9" })).status).toBe(403);
    expect((await w.call(`${path}/resolve`, { resolved: true })).json.code).toBe("validation_error");
    expect(w.server.store.thread(asked)!.messages).toHaveLength(1);
    w.server.store.resolveThread(asked, true, "person");
    expect((await w.call(`${path}/reply`, body)).json.code).toBe("thread_resolved");
    expect((await w.call(`${path}/resolve`, { resolved: false })).status).toBe(200);
    expect((await w.call(`${path}/reply`, body)).status).toBe(200);
  });
});
