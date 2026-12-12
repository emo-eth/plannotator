/**
 * What combining projects keeps. Merge into… and rename's Combine both send `POST /api/inbox/projects/:id/combine`
 * (packages/inbox/projectWrites.ts). What can regress: a combine that drops or moves a thread's messages, cards,
 * Priority or reply draft, or an undo that does not give them back.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxAuthor } from "@plannotator/core/inbox-types";
import { InboxStore } from "@plannotator/shared/inbox/store";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const AUTHOR = { kind: "agent", host: "omp", session: "ses_author", name: "author" } as const satisfies InboxAuthor;

function world() {
  const root = mkdtempSync(join(tmpdir(), "plannotator-combine-keeps-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  let store = InboxStore.open(dataDir);
  const reopen = () => (store = InboxStore.open(dataDir));
  return { root, store: () => store, reopen };
}

/** One thread with three messages, an open card linking it, Priority, and an unsent reply draft. */
function threadWithEverything(store: InboxStore, projectId: string, subject: string) {
  const root = store.sendMessage({ project_id: projectId, author: AUTHOR, subject, body: "First." }).message;
  store.sendMessage({ project_id: projectId, author: AUTHOR, body: "Second.", reply_to: root.id });
  store.sendMessage({ project_id: projectId, author: AUTHOR, body: "Third.", reply_to: root.id });
  const { card } = store.createCard({ project_id: projectId, by: AUTHOR, title: `${subject} card`, threads: [root.id] });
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
