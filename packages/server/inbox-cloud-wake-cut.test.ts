/**
 * A wake cut off by a stop is saved as `sending`. At the next start it becomes `uncertain` and is never sent again,
 * also for a bot whose wake address was taken away meanwhile (fork GRO-1167): the line under that reply then says that
 * the bot did not answer in time, not "Waking...". The cloud wake over a real store in a temp data dir, with a fake
 * webhook (no network).
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxAuthor } from "@plannotator/core/inbox-types";
import { InboxStore } from "@plannotator/shared/inbox/store";
import type { InboxCloudAgent, InboxCloudAgents } from "./inbox-cloud-agents";
import { createInboxCloudWake } from "./inbox-cloud-wake";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0).reverse()) undo();
});

const CLOUD = "cloud.0123456789ab";

test("a wake saved as sending for a bot with no address becomes uncertain at start, and nothing is sent", async () => {
  const root = mkdtempSync(join(tmpdir(), "plannotator-cloud-wake-cut-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = InboxStore.open(join(root, "data"));
  const project = store.ensureProject({ name: "billing", root: join(root, "billing") });
  const bot: InboxAuthor = { kind: "agent", host: "cloud-grok", session: CLOUD, name: "Night bot" };
  const asked = store.sendMessage({ project_id: project.id, author: bot, subject: "Retry policy", body: "Ready." }).message;
  const reply = store.sendReply(asked.id, { idempotency_key: "k-1", words: "Go ahead." }).reply;
  store.recordCloudWake(reply.id, { state: "sending", name: "Night bot", preset: "grok-bot", at: "2026-12-30T10:00:00.000Z" }, CLOUD);

  // Paired with an address once (`key_set_at`), cleared since: no address, no key.
  const agent: InboxCloudAgent = {
    session: CLOUD,
    name: "Night bot",
    preset: "grok-bot",
    url: null,
    key: null,
    project_id: project.id,
    created_at: "2026-12-01T00:00:00.000Z",
    key_set_at: "2026-12-01T00:00:00.000Z",
    key_rejected_at: null,
  };
  const agents = { list: () => [agent], agent: (session: string) => (session === CLOUD ? agent : null), homeRoot: () => null, markKeyRejected: () => {} } as unknown as InboxCloudAgents;
  const posted: string[] = [];
  const fakeFetch = (async (_url: string, init: { body: string }) => {
    posted.push(init.body);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const wake = createInboxCloudWake({ store, agents, pin: () => {}, threadUrl: (id) => `http://127.0.0.1:1/#thread=${id}`, fetch: fakeFetch, gapMs: 0, log: () => {} });
  cleanup.push(() => wake.stop());
  await wake.sweep();

  expect(store.message(reply.id)!.cloud_wake?.state).toBe("uncertain");
  expect(posted).toEqual([]);
});
