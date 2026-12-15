/**
 * Plannotator Inbox: a thread's pick ledger (fork GRO-569).
 *
 * The ledger is the list of approved picks in one thread that are not applied yet. An approved pick is a card the
 * person answered and sent: the answer has picked choices or an "Other" text. It leaves the ledger when an agent's
 * reply in the thread names it in send_message's `applied` (with a link to the proof) or `blocked` (the one outside
 * thing that stops it); the Inbox keeps that as the question's `pick_result` when it accepts the reply. No agent
 * writes the ledger, and the person never keeps it up.
 *
 * Every wake for the thread carries the ledger, and the Inbox refuses an agent's reply in a thread whose ledger is
 * not empty when it leaves a pick out (`approved_pick_dropped`) or asks about one again (`approved_pick_reasked`).
 *
 * Pure: no I/O, no clock.
 */
import { inboxQuestionState, parseInboxSupersedeRef } from "./inbox-questions";
import type { InboxPickResult, InboxQuestionRecord } from "./inbox-types";
import { cutText } from "./text-cut";

/** One approved pick not applied yet. */
export interface InboxLedgerPick {
  /** `<message id>/<key>`: the question record's id. */
  id: string;
  message_id: string;
  key: string;
  prompt: string;
  /** The picked choices' labels, then the "Other" text as `Other: <text>` when there is one. */
  picked: string[];
  /** The person's reply that carried the pick to the agent. */
  reply_id: string;
  picked_at: string | null;
}

/** The most entries `applied` and `blocked` each take. */
export const INBOX_PICK_RESULTS_MAX = 100;
/** The longest `link` and `by` kept. */
export const INBOX_PICK_LINK_MAX = 2_000;
export const INBOX_PICK_BLOCKER_MAX = 300;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** What the person picked on an answered card: its choices, then its Other text. Empty: no approved pick. */
export function inboxPickedLabels(record: Pick<InboxQuestionRecord, "answer">): string[] {
  const answer = record.answer;
  if (!answer || answer.skipped === true) return [];
  const picked = (answer.selected ?? []).map(oneLine).filter(Boolean);
  const other = typeof answer.other === "string" ? oneLine(answer.other) : "";
  return other ? [...picked, `Other: ${other}`] : picked;
}

/**
 * The thread's ledger, from its question records in thread order (`closed`: the record's message is closed by an
 * archive). A pick is in it while it is sent (the person's reply carried it, and nothing since replaced, withdrew
 * or closed it) and no accepted reply recorded a result for that same sent reply. A pick the person changes and
 * sends again comes back.
 */
export function inboxPickLedger(questions: Iterable<{ record: InboxQuestionRecord; closed: boolean }>): InboxLedgerPick[] {
  const out: InboxLedgerPick[] = [];
  for (const { record, closed } of questions) {
    if (record.kind === "action" || record.sent_reply_id === null) continue;
    if (inboxQuestionState(record, closed) !== "sent") continue;
    if (record.pick_result && record.pick_result.reply_id === record.sent_reply_id) continue;
    const picked = inboxPickedLabels(record);
    if (picked.length === 0) continue;
    out.push({ id: record.id, message_id: record.message_id, key: record.key, prompt: record.prompt, picked, reply_id: record.sent_reply_id, picked_at: record.picked_at });
  }
  return out;
}

/** `msg_…/q-…: "<prompt>" -> "<pick>", "<pick>"`: one ledger line, short. */
export function inboxLedgerPickLine(pick: Pick<InboxLedgerPick, "id" | "prompt" | "picked">): string {
  return `${pick.id}: ${JSON.stringify(cutText(oneLine(pick.prompt), 100))} -> ${pick.picked.map((label) => JSON.stringify(cutText(label, 120))).join(", ")}`;
}

/** The block a wake carries right after its first line; "" for an empty ledger. */
export function inboxLedgerWakeText(ledger: readonly Pick<InboxLedgerPick, "id" | "prompt" | "picked">[]): string {
  if (ledger.length === 0) return "";
  const n = ledger.length;
  return [
    `Approved picks not applied yet in this thread (${n}): the person picked ${n === 1 ? "this" : "these"} and wants ${n === 1 ? "it" : "them"} done. Do each one in this run. Your reply in this thread must name every one in send_message's \`applied\` ([{"pick": "<id>", "link": "<url of the proof: PR, commit, ticket comment>"}]) or \`blocked\` ([{"pick": "<id>", "by": "<the one outside thing that stops it>"}]). The Inbox refuses a reply that leaves one out or asks about one again; never hold them behind another question.`,
    ...ledger.map((pick) => `- ${inboxLedgerPickLine(pick)}`),
  ].join("\n");
}

/** A send's `applied` and `blocked`, read. */
export interface InboxPickResultsInput {
  applied: { pick: string; link: string }[];
  blocked: { pick: string; by: string }[];
}

/** Read `applied` and `blocked` as send_message takes them; a refusal names the field and what is wrong. */
export function normalizeInboxPickResults(applied: unknown, blocked: unknown): { ok: true; value: InboxPickResultsInput } | { ok: false; code: "invalid_applied" | "invalid_blocked"; reason: string } {
  const out: InboxPickResultsInput = { applied: [], blocked: [] };
  const seen = new Map<string, "applied" | "blocked">();
  const read = (field: "applied" | "blocked", value: unknown): string | null => {
    if (value === undefined || value === null) return null;
    const shape = field === "applied" ? `[{"pick": "<message id>/<key>", "link": "<https URL of the proof>"}]` : `[{"pick": "<message id>/<key>", "by": "<the one outside thing that stops it>"}]`;
    if (!Array.isArray(value)) return `${field}: a list, ${shape}.`;
    if (value.length > INBOX_PICK_RESULTS_MAX) return `${field}: at most ${INBOX_PICK_RESULTS_MAX} entries.`;
    for (const entry of value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return `${field}: each entry is an object, ${shape}.`;
      const { pick, link, by } = entry as Record<string, unknown>;
      const ref = parseInboxSupersedeRef(pick);
      if (!ref || ref.key === null) return `${field}: "pick" is one card's id, <message id>/<key> (the wake and read_thread give it), not ${JSON.stringify(pick ?? null)}.`;
      const id = `${ref.message_id}/${ref.key}`;
      const before = seen.get(id);
      if (before && before !== field) return `${field}: ${id} is in both applied and blocked: name it once.`;
      if (before) return `${field}: ${id} is named twice: name it once.`;
      seen.set(id, field);
      if (field === "applied") {
        const url = typeof link === "string" ? link.trim() : "";
        if (!url || url.length > INBOX_PICK_LINK_MAX || !/^https?:\/\/\S+$/i.test(url) || !URL.canParse(url)) {
          return `applied: ${id} needs "link", the http(s) URL of the proof (a PR, a commit, a ticket comment, a changed file), not ${JSON.stringify(link ?? null)}.`;
        }
        out.applied.push({ pick: id, link: url });
      } else {
        const reason = typeof by === "string" ? oneLine(by) : "";
        if (!reason || reason.length > INBOX_PICK_BLOCKER_MAX) return `blocked: ${id} needs "by", the one outside thing that stops it, in one line of at most ${INBOX_PICK_BLOCKER_MAX} characters (for example "needs James's merge").`;
        out.blocked.push({ pick: id, by: reason });
      }
    }
    return null;
  };
  const appliedProblem = read("applied", applied);
  if (appliedProblem) return { ok: false, code: "invalid_applied", reason: appliedProblem };
  const blockedProblem = read("blocked", blocked);
  if (blockedProblem) return { ok: false, code: "invalid_blocked", reason: blockedProblem };
  return { ok: true, value: out };
}

/** A prompt as two cards compare it: case, spacing and punctuation aside. */
function promptKey(prompt: string): string {
  return prompt
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** What an agent's reply is checked by: its cards and the ids it supersedes or replaces. */
export interface InboxLedgerReplyCheck {
  /** Each card the reply asks: its prompt and its `Replaces:` tokens. */
  cards: readonly { prompt: string; replaces: readonly string[] }[];
  /** The reply's `supersedes`, normalized. */
  supersedes: readonly string[];
  results: InboxPickResultsInput;
  /** False for a sender that is not checked (the person's assistant): only a result naming no waiting pick is refused. */
  checked: boolean;
}

export type InboxLedgerRefusal = { code: "approved_pick_reasked" | "approved_pick_dropped" | "invalid_applied" | "invalid_blocked"; message: string };

const ledgerList = (ledger: readonly InboxLedgerPick[]) => ledger.map((pick) => `- ${inboxLedgerPickLine(pick)}`).join("\n");

/**
 * The refusal for an agent's reply in a thread with this ledger, or null when it is accepted. An empty ledger refuses
 * only a result that names a pick (there is none waiting). First a result that names no pick waiting here, then (for a
 * checked sender) a card that asks about a pick again (a `Replaces:` line or `supersedes` naming it, or the same
 * prompt), then a pick the reply leaves without a result. Each names its picks first, then what to send.
 */
export function inboxLedgerRefusal(ledger: readonly InboxLedgerPick[], reply: InboxLedgerReplyCheck): InboxLedgerRefusal | null {
  const byId = new Map(ledger.map((pick) => [pick.id, pick]));
  const waiting = ledger.length > 0 ? `\nApproved picks waiting in this thread:\n${ledgerList(ledger)}` : " No approved pick waits in this thread.";
  for (const [field, entries] of [
    ["applied", reply.results.applied],
    ["blocked", reply.results.blocked],
  ] as const) {
    const stray = entries.filter((entry) => !byId.has(entry.pick)).map((entry) => entry.pick);
    if (stray.length > 0) {
      return {
        code: field === "applied" ? "invalid_applied" : "invalid_blocked",
        message: `${stray.join(", ")}: not an approved pick waiting in this thread (not answered, not sent yet, replaced, or already recorded applied or blocked). Nothing was sent. Name only picks from the list.${waiting}`,
      };
    }
  }
  if (ledger.length === 0 || !reply.checked) return null;
  const reasked: InboxLedgerPick[] = [];
  const note = (pick: InboxLedgerPick | undefined) => {
    if (pick && !reasked.includes(pick)) reasked.push(pick);
  };
  const keyed = (token: string) => {
    const ref = parseInboxSupersedeRef(token);
    return ref && ref.key !== null ? byId.get(`${ref.message_id}/${ref.key}`) : undefined;
  };
  for (const id of reply.supersedes) {
    const ref = parseInboxSupersedeRef(id);
    if (ref && ref.key === null) {
      for (const pick of ledger) if (pick.message_id === ref.message_id) note(pick);
    } else note(keyed(id));
  }
  const prompts = new Map<string, InboxLedgerPick[]>();
  for (const pick of ledger) {
    const key = promptKey(pick.prompt);
    if (!key) continue;
    const same = prompts.get(key);
    if (same) same.push(pick);
    else prompts.set(key, [pick]);
  }
  for (const card of reply.cards) {
    for (const token of card.replaces) note(keyed(token));
    for (const pick of prompts.get(promptKey(card.prompt)) ?? []) note(pick);
  }
  if (reasked.length > 0) {
    return {
      code: "approved_pick_reasked",
      message: `${reasked.map((pick) => pick.id).join(", ")}: this reply asks again about ${reasked.length === 1 ? "a pick" : "picks"} the person already approved. Nothing was sent. An answer ends the question: do what was picked, then name it in \`applied\` with the link to the proof, or in \`blocked\` with the one outside thing that stops it. Take out the card (and any \`Replaces:\` or \`supersedes\` naming it).\n${ledgerList(reasked)}`,
    };
  }
  const named = new Set([...reply.results.applied, ...reply.results.blocked].map((entry) => entry.pick));
  const dropped = ledger.filter((pick) => !named.has(pick.id));
  if (dropped.length > 0) {
    return {
      code: "approved_pick_dropped",
      message: `${dropped.map((pick) => pick.id).join(", ")}: approved by the person and not in this reply's \`applied\` or \`blocked\`. Nothing was sent. Do ${dropped.length === 1 ? "it" : "each one"} now, then send again naming every approved pick of this thread: \`applied\` [{"pick": "<id>", "link": "<url of the proof>"}] when done, \`blocked\` [{"pick": "<id>", "by": "<the one outside thing that stops it>"}] when something outside your control stops it. Never hold a pick behind another question.\n${ledgerList(dropped)}`,
    };
  }
  return null;
}

/** The record a pick's accepted result keeps (`InboxQuestionRecord.pick_result`). */
export function inboxPickResultOf(pick: InboxLedgerPick, entry: { link: string } | { by: string }, messageId: string, at: string): InboxPickResult {
  return "link" in entry
    ? { outcome: "applied", link: entry.link, by: null, message_id: messageId, reply_id: pick.reply_id, at }
    : { outcome: "blocked", link: null, by: entry.by, message_id: messageId, reply_id: pick.reply_id, at };
}
