/**
 * What combining projects keeps (GRO-377). Rename's "Combine" and Tidy both send
 * `POST /api/inbox/projects/:id/combine` (packages/inbox/projectWrites.ts), so this is the path a rename takes.
 * What can regress: a combine that drops or moves a thread's messages, cards, Priority or reply draft; an undo
 * that does not give them back; and which cloud agent a reply wakes once two projects are one. A reply wakes the
 * cloud agent that asked (its session is the thread's author), whatever project the thread sits in, so combining
 * projects never changes who is woken. GRO-324's project owner routing was reverted by
 * https://github.com/emo-eth/plannotator/pull/11. Combine and undo write nothing on the agents file.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxAuthor } from "@plannotator/core/inbox-types";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { cloudAgentsPath, createInboxCloudAgents } from "./inbox-cloud-agents";
import { createInboxCloudWake } from "./inbox-cloud-wake";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const STUDIO = { kind: "agent", host: "omp", session: "ses_studio", name: "studio" } as const satisfies InboxAuthor;

function world() {
  const root = mkdtempSync(join(tmpdir(), "plannotator-combine-keeps-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  let store = InboxStore.open(dataDir);
  const reopen = () => (store = InboxStore.open(dataDir));
  const agents = createInboxCloudAgents({ store, dataDir });
  const woken: string[] = [];
  const wakeOnce = async () => {
    const fakeFetch = (async (url: string) => {
      woken.push(new URL(url).pathname.slice(1));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const wake = createInboxCloudWake({ store, agents, pin: () => {}, threadUrl: (id) => `http://127.0.0.1:1/#thread=${id}`, fetch: fakeFetch, gapMs: 0, log: () => {} });
    cleanup.push(() => wake.stop());
    await wake.sweep();
    await wake.sweep();
  };
  return { root, dataDir, store: () => store, reopen, agents, woken, wakeOnce };
}

/** One thread with three messages, an open card linking it, Priority, and an unsent reply draft. */
function threadWithEverything(store: InboxStore, projectId: string, subject: string) {
  const root = store.sendMessage({ project_id: projectId, author: STUDIO, subject, body: "First." }).message;
  store.sendMessage({ project_id: projectId, author: STUDIO, body: "Second.", reply_to: root.id });
  store.sendMessage({ project_id: projectId, author: STUDIO, body: "Third.", reply_to: root.id });
  const { card } = store.createCard({ project_id: projectId, by: STUDIO, title: `${subject} card`, threads: [root.id] });
  store.setPriority(root.id, true);
  store.saveReplyDraft(root.id, { body: `Half a reply to ${subject}`, base: null });
  return { root, card };
}

function snapshot(store: InboxStore, threadId: string, cardId: string) {
  return {
    messages: store.thread(threadId)?.messages.length ?? 0,
    project: store.listRow(threadId)?.project.id ?? null,
    card: store.listCards().find((c) => c.id === cardId)?.threads ?? null,
    cardProject: store.cardWire(store.listCards().find((c) => c.id === cardId)!).project_id,
    priority: store.priorities().threads.some((entry) => entry.thread_id === threadId),
    draft: store.replyDraft(threadId)?.body ?? null,
  };
}

test("a combine keeps every thread's messages, card, Priority and draft, through a reload and the undo", () => {
  const w = world();
  const a = w.store().ensureProject({ name: "alpha", root: join(w.root, "alpha") });
  const b = w.store().ensureProject({ name: "bravo", root: join(w.root, "bravo") });
  const inA = threadWithEverything(w.store(), a.id, "Alpha work");
  const inB = threadWithEverything(w.store(), b.id, "Bravo work");

  w.store().combineProject(a.id, b.id);
  w.reopen();
  expect(w.store().listProjects().map((p) => p.id)).toEqual([b.id]);
  expect(w.store().listRows({ projectId: b.id }).map((row) => row.thread_id).sort()).toEqual([inA.root.id, inB.root.id].sort());
  expect(snapshot(w.store(), inA.root.id, inA.card.id)).toEqual({ messages: 3, project: b.id, card: [inA.root.id], cardProject: b.id, priority: true, draft: "Half a reply to Alpha work" });
  expect(snapshot(w.store(), inB.root.id, inB.card.id)).toEqual({ messages: 3, project: b.id, card: [inB.root.id], cardProject: b.id, priority: true, draft: "Half a reply to Bravo work" });
  // Nothing moved on disk: the thread's root still names its own folder.
  expect(w.store().message(inA.root.id)!.project_id).toBe(a.id);

  w.store().combineProject(a.id, null);
  w.reopen();
  expect(w.store().listProjects().map((p) => p.id).sort()).toEqual([a.id, b.id].sort());
  expect(snapshot(w.store(), inA.root.id, inA.card.id)).toEqual({ messages: 3, project: a.id, card: [inA.root.id], cardProject: a.id, priority: true, draft: "Half a reply to Alpha work" });
});

const authored = (agent: { session: string; name: string }) => ({ kind: "agent", host: "cloud", session: agent.session, name: agent.name }) as const satisfies InboxAuthor;

test("after a combine a reply still wakes the agent that asked, in either project, and only that one", async () => {
  const w = world();
  const a = w.store().ensureProject({ name: "alpha", root: join(w.root, "alpha") });
  const b = w.store().ensureProject({ name: "bravo", root: join(w.root, "bravo") });
  const bravoBot = (await w.agents.pair({ name: "bravobot", preset: "other", url: "https://hooks.example.invalid/bravobot", key: "k" })).agent;
  const alphaBot = (await w.agents.pair({ name: "alphabot", preset: "other", url: "https://hooks.example.invalid/alphabot", key: "k" })).agent;
  const askedInB = w.store().sendMessage({ project_id: b.id, author: authored(bravoBot), subject: "Status", body: "Shipped." }).message;
  const askedInA = w.store().sendMessage({ project_id: a.id, author: authored(alphaBot), subject: "Plan", body: "Ready?" }).message;
  const agentsFile = readFileSync(cloudAgentsPath(w.dataDir), "utf8");

  w.store().combineProject(a.id, b.id);
  expect(readFileSync(cloudAgentsPath(w.dataDir), "utf8")).toBe(agentsFile);

  w.store().sendReply(askedInB.id, { idempotency_key: "k-1", words: "Thanks." });
  w.store().sendReply(askedInA.id, { idempotency_key: "k-2", words: "Yes." });
  await w.wakeOnce();
  expect([...w.woken].sort()).toEqual(["alphabot", "bravobot"]);
});

test("undo writes nothing on the agents file, and a reply in alpha still wakes only the agent that asked there", async () => {
  const w = world();
  const a = w.store().ensureProject({ name: "alpha", root: join(w.root, "alpha") });
  const b = w.store().ensureProject({ name: "bravo", root: join(w.root, "bravo") });
  const bravoBot = (await w.agents.pair({ name: "bravobot", preset: "other", url: "https://hooks.example.invalid/bravobot", key: "k" })).agent;
  const alphaBot = (await w.agents.pair({ name: "alphabot", preset: "other", url: "https://hooks.example.invalid/alphabot", key: "k" })).agent;
  const asked = w.store().sendMessage({ project_id: a.id, author: authored(alphaBot), subject: "Status", body: "Shipped." }).message;
  w.store().sendMessage({ project_id: b.id, author: authored(bravoBot), subject: "Other", body: "Unanswered." });
  const agentsFile = readFileSync(cloudAgentsPath(w.dataDir), "utf8");

  w.store().combineProject(a.id, b.id);
  w.store().combineProject(a.id, null);
  expect(readFileSync(cloudAgentsPath(w.dataDir), "utf8")).toBe(agentsFile);

  w.store().sendReply(asked.id, { idempotency_key: "k-1", words: "Thanks." });
  await w.wakeOnce();
  expect(w.woken).toEqual(["alphabot"]);
});
