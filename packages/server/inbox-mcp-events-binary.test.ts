/**
 * MCP Events (SEP-3415; fork GRO-327) on the compiled binary: an Inbox started with `plannotator inbox --background`
 * on a temp data folder, two real MCP clients subscribed to `inbox.reply` (one over HTTP, one through the stdio shim
 * `plannotator inbox mcp`), agents writing over MCP, and the person replying through the HTTP API. Each subscription
 * gets exactly one event for its own session's reply and none for the other's.
 *
 * Needs the binary: `PLANNOTATOR_E2E_BINARY`, else `.local/plannotator` (see tests/e2e/inbox.spec.ts). Skipped without it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import * as z from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { inboxScratch, removeInboxScratch, rememberInboxOf, scratchEnv } from "../../tests/e2e/inbox-scratch";
import { until } from "../../tests/helpers/inbox-agent-door-world";
import { stopInboxesUnderWhenGone } from "../../tests/helpers/inbox-process";

const repo = resolve(import.meta.dir, "../..");
const binary = resolve(process.env.PLANNOTATOR_E2E_BINARY ?? join(repo, ".local/plannotator"));
const EVENT = "inbox.reply";
type Note = { method: string; params: Record<string, any> };

let base = "";
let env: Record<string, string> = {};
let project = "";
const clients: Client[] = [];
const streams: AbortController[] = [];

beforeAll(async () => {
  if (!existsSync(binary)) return;
  const root = inboxScratch("plannotator-inbox-events-");
  stopInboxesUnderWhenGone(root);
  env = { PATH: process.env.PATH ?? "", ...scratchEnv(root), PLANNOTATOR_UPDATE_CHECK: "0", PLANNOTATOR_INBOX_PHONES: "0", PLANNOTATOR_TEST_SANDBOX: root };
  project = join(root, "home");
  const started = spawnSync(binary, ["inbox", "--background"], { env, encoding: "utf8", timeout: 60_000 });
  expect(started.status, started.stderr).toBe(0);
  rememberInboxOf(env.PLANNOTATOR_DATA_DIR!);
  base = new URL(started.stdout.trim()).origin;
});

afterAll(async () => {
  for (const s of streams) s.abort();
  for (const c of clients) await c.close().catch(() => {});
  await removeInboxScratch();
});

async function connect(transport: StreamableHTTPClientTransport | StdioClientTransport) {
  const client = new Client({ name: "events-binary-test", version: "1.0.0" });
  const notes: Note[] = [];
  client.fallbackNotificationHandler = async (n) => void notes.push(n as Note);
  await client.connect(transport);
  clients.push(client);
  const subscribe = async (agentSession: string) => {
    const ac = new AbortController();
    streams.push(ac);
    void client.request({ method: "events/stream", params: { name: EVENT, arguments: { agent_session: agentSession }, cursor: null } } as never, z.any(), { signal: ac.signal, timeout: 300_000 }).catch(() => null);
    await until(() => notes.some((n) => n.method === "notifications/events/active"), 10_000);
    return () => notes.filter((n) => n.method === "notifications/events/event");
  };
  return { client, subscribe };
}

describe.skipIf(!existsSync(binary))("MCP Events on the compiled binary", () => {
  test("one event per reply for the subscribed session, over HTTP and through the stdio shim; none for another agent", async () => {
    const http = await connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const stdio = await connect(new StdioClientTransport({ command: binary, args: ["inbox", "mcp"], env, cwd: project }));
    const mine = await http.subscribe("ses-mine");
    const theirs = await stdio.subscribe("ses-theirs");

    const send = async (session: string, body: string) => {
      const sent = (await http.client.callTool({ name: "send_message", arguments: { agent_session: session, agent_host: "pi", project_path: project, subject: body, body } })) as { structuredContent: Record<string, string> };
      return sent.structuredContent;
    };
    const reply = async (messageId: string, words: string, key: string) => {
      const answer = await fetch(`${base}/api/inbox/messages/${messageId}/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ words, idempotency_key: key }) });
      expect(answer.status, await answer.clone().text()).toBe(200);
    };

    const a = await send("ses-mine", "Mine?");
    const b = await send("ses-theirs", "Theirs?");
    await reply(a.message_id!, "Yes, yours.", "k-a");
    await reply(a.message_id!, "Yes, yours.", "k-a"); // a retried Send writes nothing new
    await reply(b.message_id!, "Yes, theirs.", "k-b");
    // Barrier for "exactly one": a second reply to each session arrives after any duplicate or misrouted event.
    const a2 = await send("ses-mine", "Again?");
    const b2 = await send("ses-theirs", "Again?");
    await reply(a2.message_id!, "Second.", "k-a2");
    await reply(b2.message_id!, "Second.", "k-b2");
    await until(() => mine().length >= 2 && theirs().length >= 2, 10_000);

    expect(mine().map((n) => [n.params.data.reply_to, n.params.data.agent_session])).toEqual([
      [a.message_id, "ses-mine"],
      [a2.message_id, "ses-mine"],
    ]);
    expect(mine()[0]!.params.data).toMatchObject({ thread_id: a.thread_id, text: expect.stringContaining("Yes, yours.") });
    expect(theirs().map((n) => [n.params.data.reply_to, n.params.data.agent_session])).toEqual([
      [b.message_id, "ses-theirs"],
      [b2.message_id, "ses-theirs"],
    ]);
  }, 60_000);
});
