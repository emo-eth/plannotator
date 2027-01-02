import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { createInboxMcpServer, type InboxMcpContext } from "./inbox-mcp";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Result = { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };
type Tool = { handler: (input: Record<string, unknown>, ctx: unknown) => Promise<Result> };

test("send_message replay finds its key after its thread moves projects", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-inbox-mcp-move-replay-")));
  roots.push(root);
  const store = InboxStore.open(join(root, "data"));
  const source = store.ensureProject({ name: "source", root: join(root, "source") });
  const destination = store.ensureProject({ name: "destination", root: join(root, "destination") });
  const context = { store, baseUrl: () => "http://localhost:1/", resolveProject: async (path: string) => path === source.root ? source : destination } as unknown as InboxMcpContext;
  const tools = (createInboxMcpServer(context) as unknown as { _registeredTools: Record<string, Tool> })._registeredTools;
  const send = () => tools.send_message!.handler({
    project_path: source.root,
    subject: "Move replay",
    body: "The retry must not duplicate this message.",
    idempotency_key: "send-after-move",
    agent_session: "ses_agent",
    agent_host: "claude-code",
  }, {});

  const first = await send();
  expect(first.isError).toBeUndefined();
  const messageId = String(first.structuredContent!.message_id);
  expect(store.moveThread(messageId, destination.id).moved).toBe(true);
  expect(store.allProjects().map((project) => store.agentMessageByKey(project.id, "send-after-move")?.id)).toContain(messageId);
  // The route's preflight lookup sees the moved message, but the store's replay check must accept it too.
  const replay = await send();
  expect(replay.isError).toBeUndefined();
  expect(replay.structuredContent!.message_id).toBe(messageId);
  expect(store.thread(messageId)!.messages.filter((message) => message.idempotency_key === "send-after-move")).toHaveLength(1);
});
