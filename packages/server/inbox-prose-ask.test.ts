/**
 * send_message refuses a body that asks the person in prose with no card to
 * answer on (fork GRO-1006), over the real MCP endpoint. An update that only
 * holds a `?` in code, a link or a quote must still go.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { inboxProseAsk } from "@plannotator/shared/inbox/prose-ask";
import { NO_BROWSER } from "../../tests/helpers/no-browser";
import { startInboxServer, type InboxServer } from "./inbox";

const saved: Record<string, string | undefined> = {};
const roots: string[] = [];
const servers: InboxServer[] = [];
const clients: Client[] = [];

beforeEach(() => {
  for (const name of ["PLANNOTATOR_DATA_DIR", "PLANNOTATOR_BROWSER"]) saved[name] = process.env[name];
  process.env.PLANNOTATOR_BROWSER = NO_BROWSER;
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const server of servers.splice(0)) server.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-prose-ask-")));
  roots.push(root);
  const project = join(root, "app");
  mkdirSync(project, { recursive: true });
  const dataDir = join(root, "data");
  process.env.PLANNOTATOR_DATA_DIR = dataDir;
  const server = await startInboxServer({ dataDir, phones: false });
  servers.push(server);
  const client = new Client({ name: "inbox-prose-ask-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: { project_path: project, ...args } })) as { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> };
    return { refused: result.isError === true, text: result.content.map((part) => part.text).join("\n"), structured: result.structuredContent ?? {} };
  };
  return { project, call };
}

describe("send_message and a prose ask", () => {
  test("is refused with both cards shown, and nothing is written", async () => {
    const { call } = await world();
    const sent = await call("send_message", { body: "The branch is green.\n\nShip it?" });
    expect(sent.refused).toBe(true);
    expect(sent.text).toStartWith("validation_error: ");
    expect(sent.text).toContain('"Ship it?"');
    expect(sent.text).toContain("\n:::question\n");
    expect(sent.text).toContain("\n:::action\n");
    expect((await call("read_thread", {})).structured.threads ?? []).toEqual([]);
  });

  test("goes with a card, or with informational: true", async () => {
    const { call } = await world();
    for (const args of [
      { body: "The branch is green. Ship it?\n\n:::question\nShip it?\n\n- [ ] Ship\n- [ ] Wait\n:::" },
      { body: "Let me know when it's done.\n\n:::action\nApprove the deploy in Vercel\nThe release waits on it.\n:::" },
      { body: "The FAQ's new heading is: Ship it?", informational: true },
    ]) {
      const sent = await call("send_message", args);
      expect(sent.text).not.toContain("validation_error");
      expect(sent.refused).toBe(false);
    }
  });

  test("an attached file is no card, unless it is the one to approve", async () => {
    const { project, call } = await world();
    writeFileSync(join(project, "plan.md"), "# Plan\n\nMove the queue.\n");
    expect((await call("send_message", { body: "Does this plan work for you?", attachments: ["plan.md"] })).refused).toBe(true);
    const gated = await call("send_message", { body: "Does this plan work for you?", approval: "plan.md" });
    expect(gated.text).not.toContain("validation_error");
    expect(gated.refused).toBe(false);
  });
});

describe("what reads as an ask", () => {
  test("a question or a request in the agent's own prose", () => {
    for (const body of [
      "Ship it?",
      "Should I merge it now",
      "Please confirm the date.",
      "- Done.\n- Let me know which you prefer.",
      "Merged. Want me to clean up the branch?",
      "Both work, so it's your call.",
      "I'm waiting on your answer.",
      "Which one, `a` or `b`?",
      "Does [the mock](mock.html?v=2) look right?",
      "**Ready to go?**",
      "Say the word and I'll deploy.",
    ])
      expect({ body, ask: inboxProseAsk(body) !== null }).toEqual({ body, ask: true });
  });

  test("not code, links, quotes, tables, or words that say nothing is needed", () => {
    for (const body of [
      "Live at https://example.com/search?q=retry and [here](https://example.com/?a=1).",
      "The route is `/users?id=3` and `a ? b : c` is gone.",
      "```ts\nconst x = ok ? 1 : 2; // should I retry?\n```\nFixed.",
      "~~~\ncan you see this?\n~~~\nFixed.",
      "> Can you fix the retry?\n\nFixed, in the last commit.",
      'You asked "should we ship it?" and the tests now pass.',
      "| Question | Answer |\n| --- | --- |\n| Done? | Yes |",
      "## What changed?\n\nThe retry waits longer.",
      "Nothing needs your input. It's merged.",
      "I'm not waiting on you for anything.",
      "Merged, per your call yesterday.",
    ])
      expect({ body, ask: inboxProseAsk(body) }).toEqual({ body, ask: null });
  });
});
