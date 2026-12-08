/**
 * GRO-390: the order the person answered in is the order of their actions, not the order the Sends landed,
 * and a later Send tells the earlier recipient. A review session is the draft episode (opened by the first
 * unsent action, sealed by the next Send), never an idle timer.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INBOX_BRIDGE_EVENT_PATH, INBOX_BRIDGE_POLL_PATH, inboxWakeText, parseInboxBridgeCommands } from "@plannotator/shared/inbox/connection";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { startInboxServer, type InboxServer } from "./inbox";
import { windowedThread } from "./inbox-mcp-read";

const roots: string[] = [];
const servers: InboxServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function world() {
  const root = mkdtempSync(join(tmpdir(), "plannotator-answer-order-"));
  roots.push(root);
  let clock = Date.parse("2026-12-08T04:00:00.000Z");
  const store = InboxStore.open(root, { now: () => new Date(clock) });
  const project = store.ensureProject({ name: "ledger", root: "/work/ledger" });
  const ask = (session: string, thread: string, prompt: string) =>
    store.sendMessage({
      project_id: project.id,
      author: { kind: "agent", host: "claude-code", session, name: null },
      body: `:::question\n${prompt}\n\n- [ ] Yes\n- [ ] No\n\nRecommended: Yes\n:::`,
      thread,
      idempotency_key: `ask-${thread}`,
    }).message;
  return {
    store,
    root,
    tick: (ms = 60_000) => {
      clock += ms;
    },
    ask,
  };
}

const answer = (q: { key: string; kind: string; prompt: string }, selected: string) => ({ v: 1 as const, key: q.key, kind: q.kind as "single", prompt: q.prompt, selected: [selected] });

test("picks, a draft and a comment share one session across threads, and a Send seals it", () => {
  const w = world();
  const askedA = w.ask("ses-a", "alpha", "Ship NDJSON?");
  const askedB = w.ask("ses-b", "beta", "Keep the old format?");
  w.tick();
  const draft = w.store.saveReplyDraft(askedA.thread_id, { body: "Use NDJSON after all", base: null })!;
  w.tick();
  const qB = w.store.questionsOf(askedB.id)[0]!;
  w.store.savePicks(askedB.id, [{ key: qB.key, revision: qB.revision, answer: answer(qB, "No") }]);
  w.tick();
  const comment = w.store.saveMessageAnnotation(askedA.id, { id: "cmt-1", type: "COMMENT", originalText: "Ship NDJSON?", text: "Do the second one instead" });
  const picked = w.store.questionsOf(askedB.id)[0]!;
  expect(draft.review?.id).toBe(picked.review?.id);
  expect(comment.review?.id).toBe(draft.review?.id);
  expect(draft.review!.words_at! < picked.picked_at!).toBe(true);
  expect(picked.picked_at! < comment.review!.at).toBe(true);

  // An unsent draft is not a message, so the other thread's read cannot see it.
  const before = windowedThread(w.store, askedB.thread_id, { caller: "ses-b" }, "http://127.0.0.1/#beta");
  expect(JSON.stringify(before.result)).not.toContain("Use NDJSON after all");
  expect(before.result.thread.review_session ?? null).toBeNull();

  const sentB = w.store.sendReply(askedB.id, { questions: [{ key: picked.key, revision: picked.revision }], idempotency_key: "send-b" }).reply!;
  const sentA = w.store.sendReply(askedA.id, { words: "Use NDJSON after all", idempotency_key: "send-a", annotation_ids: [comment.id], clear_draft: draft.updated_at }).reply!;
  expect(sentA.review?.id).toBe(sentB.review?.id);
  expect(sentA.review?.words_at).toBe(draft.review?.words_at);
  expect(sentB.review?.id.startsWith("rvw_")).toBe(true);

  const digest = w.store.answerOrderDigestOf(sentA)!;
  expect(digest.answers).toEqual([]);
  expect(digest.annotations.map((a) => a.text)).toEqual(["Do the second one instead"]);
  expect(digest.others.map((action) => action.kind)).toEqual(["answer"]);
  expect(digest.others[0]).toMatchObject({ thread_id: askedB.thread_id, text: expect.stringContaining("No"), at: picked.picked_at });
  expect(digest.words_at! < digest.others[0]!.at).toBe(true);
  expect(digest.others[0]!.at < digest.annotations[0]!.at).toBe(true);

  // The earlier recipient is told; the later one already has the earlier reply in its own wake.
  const notices = w.store.pendingAnswerOrderNotices("ses-b");
  expect(notices.map((n) => n.message.id)).toEqual([sentA.id]);
  expect(notices[0]!.earlier.id).toBe(sentB.id);
  expect(w.store.pendingAnswerOrderNotices("ses-a")).toEqual([]);
  w.store.recordAnswerOrderNotice(sentA.id, "ses-b", "claude-code");
  expect(w.store.pendingAnswerOrderNotices("ses-b")).toEqual([]);

  const readA = windowedThread(w.store, askedA.thread_id, { caller: "ses-a" }, "http://127.0.0.1/#alpha");
  expect(readA.result.thread.review_session?.id).toBe(sentA.review?.id);
  expect(readA.result.thread.review_session?.others[0]?.value ?? readA.result.thread.review_session?.others[0]?.text).toContain("No");
  expect(readA.result.thread.messages.find((m) => m.id === sentA.id)?.review?.words_at).toBe(draft.review?.words_at);
  expect(readA.result.thread.messages.find((m) => m.id === askedA.id)?.questions?.[0]?.picked_at ?? null).toBeNull();

  // The Send sealed the sitting: the next unsent action is a new session.
  w.tick();
  const qA = w.store.questionsOf(askedA.id)[0]!;
  w.store.savePicks(askedA.id, [{ key: qA.key, revision: qA.revision, answer: answer(qA, "Yes") }]);
  expect(w.store.questionsOf(askedA.id)[0]!.review?.id).not.toBe(sentA.review?.id);
});

test("a later Send still keeps a draft's session after an earlier Send sealed it, and the earlier bot is notified", () => {
  const w = world();
  const askedA = w.ask("ses-a", "alpha", "Ship NDJSON?");
  const askedB = w.ask("ses-b", "beta", "Keep the old format?");
  w.tick();
  const draft = w.store.saveReplyDraft(askedB.thread_id, { body: "No, replace that", base: null })!;
  w.tick();
  const qA = w.store.questionsOf(askedA.id)[0]!;
  w.store.savePicks(askedA.id, [{ key: qA.key, revision: qA.revision, answer: answer(qA, "Yes") }]);
  const picked = w.store.questionsOf(askedA.id)[0]!;
  const first = w.store.sendReply(askedA.id, { questions: [{ key: picked.key, revision: picked.revision }], idempotency_key: "first" }).reply!;
  const second = w.store.sendReply(askedB.id, { words: "No, replace that", idempotency_key: "second", clear_draft: draft.updated_at }).reply!;
  expect(second.review?.id).toBe(first.review?.id);
  expect(w.store.answerOrderDigestOf(second)!.others[0]).toMatchObject({ kind: "answer", at: picked.picked_at, text: expect.stringContaining("Yes") });
  expect(w.store.pendingAnswerOrderNotices("ses-a").map((n) => n.message.id)).toEqual([second.id]);
  expect(w.store.pendingAnswerOrderNotices("ses-b")).toEqual([]);
});

test("two picks in one save keep distinct original times, and a restart keeps an unsent draft's session", () => {
  const w = world();
  const asked = w.store.sendMessage({
    project_id: w.store.ensureProject({ name: "ledger", root: "/work/ledger" }).id,
    author: { kind: "agent", host: "claude-code", session: "ses-a", name: null },
    body: ":::question\nFirst?\n\n- [ ] Yes\n- [ ] No\n\nRecommended: Yes\n:::\n\n:::question\nSecond?\n\n- [ ] Yes\n- [ ] No\n\nRecommended: Yes\n:::",
    thread: "alpha",
    idempotency_key: "ask-both",
  }).message;
  const [q1, q2] = w.store.questionsOf(asked.id);
  w.store.savePicks(asked.id, [
    { key: q1!.key, revision: q1!.revision, answer: answer(q1!, "Yes") },
    { key: q2!.key, revision: q2!.revision, answer: answer(q2!, "No") },
  ]);
  const [a, b] = w.store.questionsOf(asked.id);
  expect(a!.review?.id).toBe(b!.review?.id);
  expect(a!.picked_at! < b!.picked_at!).toBe(true);
  const draft = w.store.saveReplyDraft(asked.thread_id, { body: "both, in that order", base: null })!;
  const reopened = InboxStore.open(w.root, { now: () => new Date(Date.parse("2026-12-09T00:00:00.000Z")) });
  expect(reopened.replyDraft(asked.thread_id)?.review?.id).toBe(draft.review?.id);
  const sent = reopened.sendReply(asked.id, {
    words: "both, in that order",
    idempotency_key: "later",
    clear_draft: draft.updated_at,
    questions: [
      { key: a!.key, revision: a!.revision },
      { key: b!.key, revision: b!.revision },
    ],
  }).reply!;
  expect(sent.review?.id).toBe(draft.review?.id);
  const digest = reopened.answerOrderDigestOf(sent)!;
  expect(digest.answers.map((item) => item.value)).toEqual(["Yes", "No"]);
  expect(digest.answers[0]!.at).toBe(a!.picked_at);
  expect(digest.answers[1]!.at).toBe(b!.picked_at);
});

test("a Send that repeats a saved answer inline keeps the original pick time", () => {
  const w = world();
  const asked = w.ask("ses-a", "alpha", "Ship NDJSON?");
  const q = w.store.questionsOf(asked.id)[0]!;
  w.tick();
  w.store.savePicks(asked.id, [{ key: q.key, revision: q.revision, answer: answer(q, "Yes") }]);
  const picked = w.store.questionsOf(asked.id)[0]!;
  w.tick();
  const sent = w.store.sendReply(asked.id, {
    idempotency_key: "inline",
    words: "",
    questions: [{ key: picked.key, revision: picked.revision, answer: answer(q, "Yes") }],
  }).reply!;
  const stored = w.store.questionsOf(asked.id)[0]!;
  expect(stored.picked_at).toBe(picked.picked_at);
  expect(w.store.answerOrderDigestOf(sent)!.answers[0]!.at).toBe(picked.picked_at);
});


test("a wake names the sitting and a review notice is not worded as a reply to answer", () => {
  const w = world();
  const askedA = w.ask("ses-a", "alpha", "Ship NDJSON?");
  const askedB = w.ask("ses-b", "beta", "Keep the old format?");
  w.tick();
  const draft = w.store.saveReplyDraft(askedA.thread_id, { body: "Use NDJSON", base: null })!;
  w.tick();
  w.store.savePicks(askedB.id, [{ key: w.store.questionsOf(askedB.id)[0]!.key, revision: 0, answer: answer(w.store.questionsOf(askedB.id)[0]!, "No") }]);
  const picked = w.store.questionsOf(askedB.id)[0]!;
  const sentB = w.store.sendReply(askedB.id, { questions: [{ key: picked.key, revision: picked.revision }], idempotency_key: "b" }).reply!;
  const sentA = w.store.sendReply(askedA.id, { words: "Use NDJSON", idempotency_key: "a", clear_draft: draft.updated_at }).reply!;
  const review = w.store.answerOrderDigestOf(sentA)!;
  const text = inboxWakeText({ type: "reply", id: sentA.id, thread_id: sentA.thread_id, subject: "alpha", body: sentA.body, review });
  expect(text).toContain(`Review session ${review.id}`);
  expect(text).toContain("No");
  expect(text).toContain(picked.picked_at!);
  const notice = w.store.pendingAnswerOrderNotices("ses-b")[0]!;
  const told = inboxWakeText({
    type: "message",
    id: `${sentA.id}~review~ses-b`,
    thread_id: sentA.thread_id,
    subject: "alpha",
    body: sentA.body,
    review,
    review_notice: { of: notice.earlier.id, review_id: sentA.review!.id, at: sentA.created_at },
  });
  expect(told).toContain("not a reply from the person");
  expect(told).toContain("not addressed to you");
  expect(told).not.toContain("This is a user reply");
  expect(notice.earlier.id).toBe(sentB.id);
});


test("the bridge hands the later reply's order to the earlier session, and a delivery settles the notice only", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-answer-order-bridge-")));
  roots.push(root);
  const server = await startInboxServer({ dataDir: root });
  servers.push(server);
  const store = server.store;
  const project = store.ensureProject({ name: "ledger", root: "/work/ledger" });
  const ask = (session: string, thread: string) =>
    store.sendMessage({
      project_id: project.id,
      author: { kind: "agent", host: "claude-code", session, name: null },
      body: ":::question\nShip it?\n\n- [ ] Yes\n- [ ] No\n\nRecommended: Yes\n:::",
      thread,
      idempotency_key: `ask-${thread}`,
    }).message;
  const askedB = ask("ses-b", "beta");
  const askedA = ask("ses-a", "alpha");
  const draft = store.saveReplyDraft(askedA.thread_id, { body: "No, do the second", base: null })!;
  const qB = store.questionsOf(askedB.id)[0]!;
  store.savePicks(askedB.id, [{ key: qB.key, revision: qB.revision, answer: answer(qB, "Yes") }]);
  const picked = store.questionsOf(askedB.id)[0]!;
  store.sendReply(askedB.id, { questions: [{ key: picked.key, revision: picked.revision }], idempotency_key: "send-b" });
  store.sendReply(askedA.id, { words: "No, do the second", idempotency_key: "send-a", clear_draft: draft.updated_at });

  const poll = async (session: string) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${INBOX_BRIDGE_POLL_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ session, waitMs: 0 }),
    });
    expect(response.status).toBe(200);
    return parseInboxBridgeCommands(await response.text());
  };
  const forA = await poll("ses-a");
  expect(forA.some((command) => command.review?.others.some((action) => action.text.includes("Yes") && action.at === picked.picked_at))).toBe(true);
  const forB = await poll("ses-b");
  const notice = forB.find((command) => command.review_notice);
  expect(notice?.review_notice?.of).toBeTruthy();
  expect(notice?.body).toContain("No, do the second");
  expect(inboxWakeText(notice!)).toContain("not addressed to you");
  expect(forB.some((command) => command.id === notice!.id.replace(/~review~ses-b$/, ""))).toBe(false);

  const delivered = await fetch(`http://127.0.0.1:${server.port}${INBOX_BRIDGE_EVENT_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
    body: JSON.stringify({ session: "ses-b", host: "claude-code", type: "delivered", id: notice!.id }),
  });
  expect(delivered.status).toBe(200);
  expect((await poll("ses-b")).some((command) => command.review_notice)).toBe(false);
  expect(store.message(askedB.id)?.delivery ?? null).toBeNull();
});
