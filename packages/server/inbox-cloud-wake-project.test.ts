/**
 * A person's reply wakes the cloud agent that owns the thread's project, never another cloud agent only because its
 * message was the one answered (GRO-324). An agent owns the project whose folder has its name (no project set). A
 * reply in a project another cloud agent owns waits for its owner with no cloud wake state: saddle's relay wakes
 * that one. A project nobody owns wakes as before. The cloud wake over a real store in a temp data dir, with a fake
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

const CREATORDEX = "cloud.00000000c0de";
const SADDLER = "cloud.000000005add";

const cloudAgent = (session: string, name: string): InboxCloudAgent => ({
  session,
  name,
  preset: "other",
  url: `https://hooks.example.invalid/${name}`,
  key: "test-key",
  project_id: null,
  created_at: "2026-12-01T00:00:00.000Z",
  key_set_at: "2026-12-01T00:00:00.000Z",
  key_rejected_at: null,
});

/** A store with creatordex and chezmoi projects, creatordex and saddler paired, and the wake running. */
async function world() {
  const root = mkdtempSync(join(tmpdir(), "plannotator-cloud-wake-project-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = InboxStore.open(join(root, "data"));
  const list = [cloudAgent(CREATORDEX, "creatordex"), cloudAgent(SADDLER, "saddler")];
  const agents = { list: () => list, agent: (session: string) => list.find((a) => a.session === session) ?? null, homeRoot: () => null, markKeyRejected: () => {} } as unknown as InboxCloudAgents;
  const woken: string[] = [];
  const fakeFetch = (async (url: string) => {
    woken.push(new URL(url).pathname.slice(1));
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const wake = createInboxCloudWake({ store, agents, pin: () => {}, threadUrl: (id) => `http://127.0.0.1:1/#thread=${id}`, fetch: fakeFetch, gapMs: 0, log: () => {} });
  cleanup.push(() => wake.stop());
  const project = (name: string) => store.ensureProject({ name, root: join(root, name) }).id;
  const post = (session: string, name: string, projectId: string) => {
    const author: InboxAuthor = { kind: "agent", host: "cloud", session, name };
    const asked = store.sendMessage({ project_id: projectId, author, subject: "Status", body: "Shipped it." }).message;
    return store.sendReply(asked.id, { idempotency_key: `k-${asked.id}`, words: "Thanks." }).reply;
  };
  return { store, wake, woken, project, post };
}

test("a reply in creatordex's own project wakes creatordex once", async () => {
  const { store, wake, woken, project, post } = await world();
  const reply = post(CREATORDEX, "creatordex", project("creatordex"));
  await wake.sweep();
  await wake.sweep();
  expect(woken).toEqual(["creatordex"]);
  expect(store.message(reply.id)!.cloud_wake?.name).toBe("creatordex");
});

test("a reply to saddler in creatordex's project wakes no one here; it waits for the relay", async () => {
  const { store, wake, woken, project, post } = await world();
  const reply = post(SADDLER, "saddler", project("creatordex"));
  await wake.sweep();
  expect(woken).toEqual([]);
  expect(store.message(reply.id)!.cloud_wake ?? null).toBeNull();
  expect(store.pendingReplies(SADDLER).map((m) => m.id)).toEqual([reply.id]);
});

test("a reply to saddler in a project no cloud agent owns wakes saddler", async () => {
  const { store, wake, woken, project, post } = await world();
  const reply = post(SADDLER, "saddler", project("chezmoi"));
  await wake.sweep();
  expect(woken).toEqual(["saddler"]);
  expect(store.message(reply.id)!.cloud_wake?.name).toBe("saddler");
});
