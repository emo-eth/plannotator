import { expect, test } from "bun:test";
import {
  inboxLedgerPickLine,
  inboxLedgerRefusal,
  inboxLedgerWakeText,
  inboxPickLedger,
  inboxPickedLabels,
  inboxPickResultOf,
  normalizeInboxPickResults,
  type InboxLedgerPick,
} from "./inbox-pick-ledger";
import type { InboxQuestionRecord } from "./inbox-types";

const MSG_1 = "msg_01M9V97TJN61TPEW6VBDPN6KJ0";
const MSG_2 = "msg_01M9V97TJN61TPEW6VBDPN6KJ2";
const MSG_3 = "msg_01M9V97TJN61TPEW6VBDPN6KJ3";
const MSG_DONE = "msg_01M9V97TJN61TPEW6VBDPN6KJ4";
const MSG_NEW = "msg_01M9V97TJN61TPEW6VBDPN6KJ5";
const KEY_1 = "q-018346b6";
const KEY_2 = "q-02e0ac16";
const KEY_3 = "q-2e9785df";
const KEY_4 = "q-aaaaaaaa";
const P1 = `${MSG_1}/${KEY_1}`;
const P2 = `${MSG_2}/${KEY_2}`;

const base = (): InboxQuestionRecord =>
  ({
    id: `${MSG_1}/${KEY_1}`,
    message_id: MSG_1,
    key: KEY_1,
    kind: "single",
    prompt: "Approve?",
    answer: { selected: ["Approve"] },
    revision: 1,
    sent_revision: 1,
    sent_reply_id: "reply",
    picked_at: null,
    superseded_by: null,
    set_aside: null,
    pick_result: null,
  }) as InboxQuestionRecord;

const ledgerPick = (record: InboxQuestionRecord, picked = ["Approve"]): InboxLedgerPick => ({
  id: record.id,
  message_id: record.message_id,
  key: record.key,
  prompt: record.prompt,
  picked,
  reply_id: record.sent_reply_id!,
  picked_at: record.picked_at,
});

test("sent picks remain until their result is recorded for that sent reply", () => {
  const record = base();
  const ledger = inboxPickLedger([{ record, closed: false }]);
  expect(ledger.map((pick) => pick.id)).toEqual([record.id]);
  const results = { applied: [], blocked: [] };
  expect(inboxLedgerRefusal(ledger, { cards: [], supersedes: [], results, checked: true })?.code).toBe("approved_pick_dropped");
  expect(inboxLedgerRefusal(ledger, { cards: [{ prompt: "Approve?", replaces: [] }], supersedes: [], results, checked: true })?.code).toBe("approved_pick_reasked");
  expect(
    inboxLedgerRefusal(ledger, {
      cards: [],
      supersedes: [],
      results: { applied: [{ pick: record.id, link: "https://example.com/proof" }], blocked: [] },
      checked: true,
    }),
  ).toBeNull();
  expect(
    inboxPickLedger([
      {
        record: {
          ...record,
          pick_result: { outcome: "applied", link: "https://example.com/proof", by: null, message_id: "result", reply_id: "reply", at: "now" },
        },
        closed: false,
      },
    ]),
  ).toEqual([]);
});

test("the ledger keeps only sent, unclosed, non-empty picks and a changed pick comes back", () => {
  const record = base();
  const kept = (changed: Partial<InboxQuestionRecord>) => inboxPickLedger([{ record: { ...record, ...changed }, closed: false }]);

  expect(kept({ revision: 2, sent_revision: 1 })).toEqual([]);
  expect(kept({ answer: { selected: ["Approve"], skipped: true } })).toEqual([]);
  expect(kept({ answer: { selected: ["  "], other: "\n\t" } })).toEqual([]);
  expect(kept({ superseded_by: `${MSG_NEW}/q-0000000a` })).toEqual([]);
  expect(kept({ kind: "action" })).toEqual([]);
  expect(inboxPickLedger([{ record, closed: true }])).toEqual([]);

  const changed = kept({
    answer: { selected: ["Apply all 5", " Hold "], other: "  do\nnow  " },
    pick_result: { outcome: "applied", link: "https://example.com/old", by: null, message_id: "result", reply_id: "older-reply", at: "now" },
  });
  expect(changed).toHaveLength(1);
  expect(changed[0]!.picked).toEqual(["Apply all 5", "Hold", "Other: do now"]);
  expect(changed[0]!.reply_id).toBe("reply");
  expect(inboxPickedLabels({ answer: { selected: ["One", "Two"], other: "Also this" } })).toEqual(["One", "Two", "Other: Also this"]);
  expect(inboxPickedLabels({ answer: { selected: [] } })).toEqual([]);
});

test("wake text lists every waiting pick and is empty for an empty ledger", () => {
  const first = base();
  const second = { ...base(), id: `${MSG_2}/${KEY_2}`, message_id: MSG_2, key: KEY_2, prompt: "Which fixes?", answer: { selected: ["All"] } } as InboxQuestionRecord;
  const ledger = inboxPickLedger([
    { record: first, closed: false },
    { record: second, closed: false },
  ]);
  const wake = inboxLedgerWakeText(ledger);
  expect(wake).toContain("Approved picks not applied yet in this thread (2)");
  expect(wake).toContain(`- ${inboxLedgerPickLine(ledger[0]!)}`);
  expect(wake).toContain(`- ${inboxLedgerPickLine(ledger[1]!)}`);
  expect(wake).toContain('"Which fixes?" -> "All"');
  expect(inboxLedgerWakeText([])).toBe("");
});

test("refusals name exact picks, check re-asks before drops, and skip the assistant's re-asks", () => {
  const one = base();
  const two = { ...base(), id: `${MSG_2}/${KEY_3}`, message_id: MSG_2, key: KEY_3, prompt: "Approve the fixes?" } as InboxQuestionRecord;
  const ledger = [ledgerPick(one), ledgerPick(two)];

  const dropped = inboxLedgerRefusal(ledger, {
    cards: [],
    supersedes: [],
    results: { applied: [{ pick: one.id, link: "https://example.com/proof" }], blocked: [] },
    checked: true,
  });
  expect(dropped?.code).toBe("approved_pick_dropped");
  expect(dropped?.message.startsWith(`${two.id}:`)).toBe(true);
  expect(dropped?.message).not.toContain(one.id);

  const reaskedByPrompt = inboxLedgerRefusal(ledger, {
    cards: [{ prompt: "APPROVE?!", replaces: [] }],
    supersedes: [],
    results: { applied: [], blocked: [] },
    checked: true,
  });
  expect(reaskedByPrompt?.code).toBe("approved_pick_reasked");
  expect(reaskedByPrompt?.message.startsWith(`${one.id}:`)).toBe(true);
  expect(reaskedByPrompt?.message).not.toContain(`: ${two.id}:`);

  const reaskedBySupersede = inboxLedgerRefusal(ledger, {
    cards: [],
    supersedes: [MSG_2],
    results: { applied: [], blocked: [] },
    checked: true,
  });
  expect(reaskedBySupersede?.code).toBe("approved_pick_reasked");
  expect(reaskedBySupersede?.message).toContain(two.id);
  expect(reaskedBySupersede?.message).not.toContain(one.id);

  const reaskedByReplaces = inboxLedgerRefusal(ledger, {
    cards: [{ prompt: "Something else", replaces: [two.id] }],
    supersedes: [],
    results: { applied: [], blocked: [] },
    checked: true,
  });
  expect(reaskedByReplaces?.code).toBe("approved_pick_reasked");
  expect(reaskedByReplaces?.message).toContain(two.id);

  expect(
    inboxLedgerRefusal(ledger, {
      cards: [{ prompt: "Approve?", replaces: [] }],
      supersedes: [],
      results: { applied: [], blocked: [] },
      checked: false,
    }),
  ).toBeNull();
  expect(
    inboxLedgerRefusal(ledger, {
      cards: [],
      supersedes: [],
      results: { applied: [], blocked: [] },
      checked: false,
    }),
  ).toBeNull();

  expect(
    inboxLedgerRefusal(ledger, {
      cards: [],
      supersedes: [],
      results: {
        applied: [{ pick: one.id, link: "https://example.com/proof" }],
        blocked: [{ pick: two.id, by: "needs James's merge" }],
      },
      checked: true,
    }),
  ).toBeNull();

  expect(
    inboxLedgerRefusal([], { cards: [{ prompt: "Approve?", replaces: [] }], supersedes: [], results: { applied: [], blocked: [] }, checked: true }),
  ).toBeNull();
  const stray = inboxLedgerRefusal([], {
    cards: [],
    supersedes: [],
    results: { applied: [{ pick: one.id, link: "https://example.com/proof" }], blocked: [] },
    checked: true,
  });
  expect(stray?.code).toBe("invalid_applied");
  expect(stray?.message).toContain(one.id);
  const strayBlocked = inboxLedgerRefusal(ledger, {
    cards: [],
    supersedes: [],
    results: { applied: [], blocked: [{ pick: `${MSG_3}/${KEY_4}`, by: "blocked" }] },
    checked: false,
  });
  expect(strayBlocked?.code).toBe("invalid_blocked");
});

test("pick results are normalized, validated and recorded against the sent reply", () => {
  const normalized = normalizeInboxPickResults(
    [{ pick: P1, link: " https://example.com/proof " }],
    [{ pick: P2, by: "  needs\nmerge " }],
  );
  expect(normalized).toEqual({
    ok: true,
    value: {
      applied: [{ pick: P1, link: "https://example.com/proof" }],
      blocked: [{ pick: P2, by: "needs merge" }],
    },
  });
  expect(normalizeInboxPickResults([{ pick: P1, link: "not-a-url" }], []).ok).toBe(false);
  expect(normalizeInboxPickResults([{ pick: MSG_1, link: "https://example.com" }], []).ok).toBe(false);
  expect(normalizeInboxPickResults([{ pick: P1, link: "https://example.com" }], [{ pick: P1, by: "blocked" }]).ok).toBe(false);
  expect(normalizeInboxPickResults([{ pick: P1, link: "https://example.com" }, { pick: P1, link: "https://example.com/2" }], []).ok).toBe(false);
  expect(normalizeInboxPickResults([], [{ pick: P2, by: " " }]).ok).toBe(false);

  const record = base();
  const pick = ledgerPick(record);
  expect(inboxPickResultOf(pick, { link: "https://example.com/proof" }, MSG_DONE, "2026-12-14T23:00:00.000Z")).toEqual({
    outcome: "applied",
    link: "https://example.com/proof",
    by: null,
    message_id: MSG_DONE,
    reply_id: "reply",
    at: "2026-12-14T23:00:00.000Z",
  });
  expect(inboxPickResultOf(pick, { by: "needs James's merge" }, MSG_DONE, "2026-12-14T23:00:00.000Z")).toEqual({
    outcome: "blocked",
    link: null,
    by: "needs James's merge",
    message_id: MSG_DONE,
    reply_id: "reply",
    at: "2026-12-14T23:00:00.000Z",
  });
});
