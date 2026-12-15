/**
 * GRO-569 replay fixture: copied, sanitized historical records of the GRO-551 "Decision blow-up" thread
 * (msg_01M9V97TJN61TPEW6VBDPN6KJ0). Every test copies the fixture into its own temp data dir and starts a
 * spare-port Inbox; nothing reads or touches the real ~/.plannotator data folder.
 *
 * V1/V2: send_message refuses a reply that drops an approved pick or re-asks one, naming the exact pick and
 * writing nothing to messages.jsonl (or questions.jsonl for a re-ask).
 * V3: a complete applied/blocked reply is accepted, the next cloud wake carries no ledger, and a reply in an
 * empty-ledger thread is accepted.
 * V4: the local test webhook receives the wake for each copied round (3:35, 4:17 and 5:18 PM PT on Dec 14),
 * with ledger lines matching the hand count from questions.jsonl and no pick from another thread.
 */
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startInboxServer, type InboxServer } from "./inbox";

const FIXTURE = resolve(import.meta.dir, "../../tests/test-fixtures/gro-551-replay");
const PROJECT_KEY = "compass-64a559";
const ROOT_ID = "msg_01M9V97TJN61TPEW6VBDPN6KJ0";
const HISTORICAL_AGENT_SESSION = "cloud.ddfc42905129";

const PICK = {
  questions: "msg_01M9V97TJN61TPEW6VBDPN6KJ0/q-018346b6",
  notes: "msg_01M9VBG45TPPEHX4DP2SWF9WAJ/q-2e9785df",
  fixes: "msg_01M9VCFM3EGEB0CTV7YJWXZK95/q-02e0ac16",
  corrected: "msg_01M9VGQTCQ8W0HQ4QXXN4N5AHD/q-ad195f6e",
  section5: "msg_01M9VJNG9WE5BF8FNGAJADZV2C/q-a428ffdd",
} as const;
const ALL_PICKS = [PICK.questions, PICK.notes, PICK.fixes, PICK.corrected, PICK.section5];
const OTHER_THREAD_PICK = "msg_replay_other_root/q-other";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type FixtureLine = { id: string; seq: number; at: string; record: Record<string, any> };
type ToolResult = { isError?: boolean; content?: { type?: string; text?: string }[]; structuredContent?: Record<string, any> };

function readJsonl(path: string): FixtureLine[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as FixtureLine);
}

function copyFixture(options: { cutoff?: string; otherThread?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-gro551-replay-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const source = join(FIXTURE, "inbox", "projects", PROJECT_KEY);
  const projectDir = join(root, "inbox", "projects", PROJECT_KEY);
  mkdirSync(projectDir, { recursive: true });
  cpSync(join(source, "project.json"), join(projectDir, "project.json"));

  let messages = readJsonl(join(source, "messages.jsonl")).filter((line) => !options.cutoff || line.record.created_at <= options.cutoff);
  const included = new Set(messages.map((line) => line.id));
  let questions = readJsonl(join(source, "questions.jsonl")).filter((line) => included.has(line.record.message_id));

  if (options.otherThread) {
    const otherRoot = "msg_replay_other_root";
    const otherReply = "msg_replay_other_reply";
    messages = [
      ...messages,
      {
        v: 1,
        kind: "message",
        id: otherRoot,
        seq: 90001,
        at: "2026-12-14T22:00:00.000Z",
        record: {
          id: otherRoot,
          project_id: "prj_01M71QVXQ13F1JBBSJ2F8FWA33",
          thread_id: otherRoot,
          reply_to: null,
          author: { kind: "agent", host: "cloud-grok", session: "cloud.000000000000", name: "other" },
          subject: "Other thread",
          body: ":::question\nOther thread question?\n\n- [ ] Approve\n:::",
          created_at: "2026-12-14T22:00:00.000Z",
          wakes: true,
        },
      },
      {
        v: 1,
        kind: "message",
        id: otherReply,
        seq: 90002,
        at: "2026-12-14T22:05:00.000Z",
        record: {
          id: otherReply,
          project_id: "prj_01M71QVXQ13F1JBBSJ2F8FWA33",
          thread_id: otherRoot,
          reply_to: otherRoot,
          author: { kind: "person" },
          subject: null,
          body: "Answered 1 question.",
          created_at: "2026-12-14T22:05:00.000Z",
          wakes: null,
        },
      },
    ];
    questions = [
      ...questions,
      {
        v: 1,
        kind: "question",
        id: OTHER_THREAD_PICK,
        seq: 90003,
        at: "2026-12-14T22:05:00.000Z",
        record: {
          id: OTHER_THREAD_PICK,
          project_id: "prj_01M71QVXQ13F1JBBSJ2F8FWA33",
          message_id: otherRoot,
          key: "q-other",
          position: 0,
          kind: "single",
          prompt: "Other thread question?",
          parsed: { context: null, choices: [{ label: "Approve", description: null, recommended: false, settled: false }], aliases: [null], recommendation: null, suggested_text: null },
          answer: { selected: ["Approve"] },
          revision: 1,
          sent_revision: 1,
          picked_at: "2026-12-14T22:05:00.000Z",
          sent_reply_id: otherReply,
        },
      },
    ];
  }

  const messagesPath = join(projectDir, "messages.jsonl");
  const questionsPath = join(projectDir, "questions.jsonl");
  writeFileSync(messagesPath, `${messages.map((line) => JSON.stringify(line)).join("\n")}\n`);
  writeFileSync(questionsPath, `${questions.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return { root, dataDir: root, messagesPath, questionsPath };
}

function writeHistoricalAgent(dataDir: string, wakeUrl: string) {
  writeFileSync(
    join(dataDir, "inbox", "cloud-agents.json"),
    JSON.stringify({
      v: 1,
      agents: [
        {
          session: HISTORICAL_AGENT_SESSION,
          name: "compass",
          preset: "grok-bot",
          url: wakeUrl,
          key: "test-webhook-secret",
          project_id: null,
          created_at: "2026-12-14T22:00:00.000Z",
          key_set_at: "2026-12-14T22:00:00.000Z",
          key_rejected_at: null,
        },
      ],
    }),
  );
}

async function world(options: { cutoff?: string; otherThread?: boolean; wakeUrl?: string } = {}) {
  const copied = copyFixture(options);
  if (options.wakeUrl) writeHistoricalAgent(copied.dataDir, options.wakeUrl);
  const server = await startInboxServer({
    dataDir: copied.dataDir,
    ...(options.wakeUrl ? { cloudWake: { gapMs: 0, timeoutMs: 1_000 } } : {}),
  });
  cleanups.push(() => server.stop());
  return { ...copied, server };
}

async function connect(server: InboxServer) {
  const client = new Client({ name: "pick-ledger-replay", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
  cleanups.push(() => client.close());
  return client;
}

async function sendMessage(client: Client, args: Record<string, unknown>) {
  const raw = (await client.callTool({
    name: "send_message",
    arguments: { agent_session: "ses_pick_ledger_replay", agent_host: "claude-code", ...args },
  })) as unknown as ToolResult;
  return {
    isError: raw.isError === true,
    text: raw.content?.find((part) => typeof part.text === "string")?.text ?? "",
    structured: raw.structuredContent ?? {},
  };
}

function localWebhook() {
  const seen: { body: Record<string, any>; headers: Record<string, string> }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      seen.push({ body: (await req.json()) as Record<string, any>, headers: Object.fromEntries(req.headers) });
      return Response.json({ type: "routine_fire" });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/wake`, seen };
}

async function personReplyAndWake(server: InboxServer, words: string) {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/inbox/messages/${ROOT_ID}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ serverSession: server.serverSession, words, idempotency_key: `replay-${words}` }),
  });
  expect(response.status).toBe(200);
  // The webhook is posted inside sweep(), so awaiting the sweep means the local webhook has the wake.
  await server.cloudWake.sweep();
}

function wakeFor(seen: { body: Record<string, any> }[], marker: string) {
  return seen.find((request) => typeof request.body?.text === "string" && request.body.text.includes(marker))?.body ?? null;
}

function ledgerIds(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("- msg_"))
    .map((line) => line.slice(2).split(":")[0]!);
}

test("V1 replay: dropping one approved pick returns approved_pick_dropped naming it and writes nothing", async () => {
  const w = await world({ cutoff: "2026-12-15T01:18:28.777Z" });
  const client = await connect(w.server);
  const before = readFileSync(w.messagesPath, "utf8");
  const missing = PICK.section5;
  const answer = await sendMessage(client, {
    reply_to: ROOT_ID,
    body: "Applied the four earlier picks.",
    applied: ALL_PICKS.filter((pick) => pick !== missing).map((pick, index) => ({ pick, link: `https://example.com/proof/${index + 1}` })),
  });
  expect(answer.isError).toBe(true);
  expect(answer.text.startsWith(`approved_pick_dropped: ${missing}:`)).toBe(true);
  expect(answer.text).toContain(missing);
  expect(readFileSync(w.messagesPath, "utf8")).toBe(before);
});

test("V2 replay: a card that re-asks an approved card returns approved_pick_reasked naming it and changes nothing", async () => {
  const w = await world({ cutoff: "2026-12-15T01:18:28.777Z" });
  const client = await connect(w.server);
  const beforeMessages = readFileSync(w.messagesPath, "utf8");
  const beforeQuestions = readFileSync(w.questionsPath, "utf8");
  const answer = await sendMessage(client, {
    reply_to: ROOT_ID,
    body: ":::question\nWhich of these should I apply to the shared Inbox skill and the bot charters?\n\n- [ ] Yes\n- [ ] No\n:::\n\nDone with the rest.",
    applied: ALL_PICKS.map((pick, index) => ({ pick, link: `https://example.com/proof/${index + 1}` })),
  });
  expect(answer.isError).toBe(true);
  expect(answer.text.startsWith(`approved_pick_reasked: ${PICK.fixes}:`)).toBe(true);
  expect(answer.text).toContain(PICK.fixes);
  expect(readFileSync(w.messagesPath, "utf8")).toBe(beforeMessages);
  expect(readFileSync(w.questionsPath, "utf8")).toBe(beforeQuestions);
});

test("V3 replay: a full applied/blocked reply is accepted, the next wake has an empty ledger, and an empty-ledger thread is accepted", async () => {
  const hook = localWebhook();
  const w = await world({ cutoff: "2026-12-15T01:18:28.777Z", wakeUrl: hook.url });
  const client = await connect(w.server);
  const beforeMessages = readFileSync(w.messagesPath, "utf8");
  const answer = await sendMessage(client, {
    reply_to: ROOT_ID,
    body: "All approved picks are done or named with the one outside blocker.",
    applied: ALL_PICKS.slice(0, 3).map((pick, index) => ({ pick, link: `https://example.com/proof/${index + 1}` })),
    blocked: ALL_PICKS.slice(3).map((pick) => ({ pick, by: "needs James's merge" })),
  });
  expect(answer.isError).toBe(false);
  expect(typeof answer.structured.message_id).toBe("string");
  expect(readFileSync(w.messagesPath, "utf8")).not.toBe(beforeMessages);
  expect(w.server.store.pickLedger(ROOT_ID)).toEqual([]);

  const marker = "wake-after-full-reply";
  await personReplyAndWake(w.server, marker);
  const wake = wakeFor(hook.seen, marker);
  expect(wake).not.toBeNull();
  expect(wake!.ledger).toBeUndefined();
  expect(ledgerIds(String(wake!.text))).toEqual([]);
  expect(String(wake!.text)).not.toContain("Approved picks not applied yet");

  // A thread with no approved picks accepts a plain reply through the same send_message path.
  const projectDir = join(w.root, "empty-project");
  mkdirSync(projectDir, { recursive: true });
  const started = await sendMessage(client, { project_path: projectDir, body: "A plain thread with no cards." });
  expect(started.isError).toBe(false);
  const reply = await sendMessage(client, { reply_to: started.structured.message_id, body: "A plain reply with nothing to apply." });
  expect(reply.isError).toBe(false);
});

test("V4 replay: each copied round's webhook wake carries exactly its hand-counted ledger picks", async () => {
  const rounds = [
    { cutoff: "2026-12-14T23:35:44.750Z", marker: "round-1535-pt", picks: [PICK.questions, PICK.notes, PICK.fixes] },
    { cutoff: "2026-12-15T00:17:39.935Z", marker: "round-1617-pt", picks: [PICK.questions, PICK.notes, PICK.fixes, PICK.corrected] },
    { cutoff: "2026-12-15T01:18:28.777Z", marker: "round-1718-pt", picks: ALL_PICKS },
  ];
  for (const round of rounds) {
    const hook = localWebhook();
    const w = await world({ cutoff: round.cutoff, otherThread: true, wakeUrl: hook.url });
    await personReplyAndWake(w.server, round.marker);
    const wake = wakeFor(hook.seen, round.marker);
    expect(wake).not.toBeNull();
    expect(ledgerIds(String(wake!.text))).toEqual(round.picks);
    expect(ledgerIds(String(wake!.ledger))).toEqual(round.picks);
    expect(String(wake!.text)).not.toContain(OTHER_THREAD_PICK);
    expect(String(wake!.ledger)).not.toContain(OTHER_THREAD_PICK);
  }
});
