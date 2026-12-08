/**
 * GRO-390: the order the person answered in, across the threads of one review sitting.
 *
 * A review session is the person's own draft episode, not a clock: it opens
 * on their first unsent action (a pick, an action item's Done or Can't do it,
 * reply words, a comment) after the last Send, spans threads, and is sealed
 * by the first Send after it (the Sends of one episode: every answer, words
 * or comment saved before that Send keeps the session id and its own time).
 * Actions after the seal start a new session. Nothing here uses an idle
 * timer: two answers a day apart while nothing was sent are the same session,
 * and two answers a second apart across a Send are not.
 *
 * The shapes below are additive fields on records the Inbox already keeps
 * (`review` on a person's message, a question record, an annotation and a
 * reply draft); older readers ignore them. Only committed messages (a Send)
 * are ever described to an agent, so an unsent draft, an unsent pick or an
 * unsent comment never leaks through another thread.
 */

import { inboxLastSentText } from './inbox-last-sent';

/** The most actions another reply contributes to one digest; past it, `others_total` says how many, and `more` names where to read them. */
export const INBOX_ANSWER_ORDER_OTHERS_MAX = 12;

/** The most characters one other action's words keep in a digest; a longer one names its reply to read whole. */
export const INBOX_ANSWER_ORDER_TEXT_MAX = 600;

/** A review session's id: `rvw_` and a ULID (packages/shared/inbox/store.ts mints it). */
export const INBOX_ANSWER_ORDER_ID_RE = /^rvw_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * What one action of the person's keeps of the session it was taken in: the
 * session id and when they took it (the original time; a later edit keeps
 * the id and moves `at`). `words_at` is only on a reply draft: when the
 * person's words were last written, apart from a pick or a comment saved
 * after them.
 */
export interface InboxAnswerOrderRef {
  id: string;
  at: string;
  words_at?: string;
}

/** One answer of the reply being described: its question, when it was picked, and what it says. */
export interface InboxAnswerOrderAnswer {
  message_id: string;
  key: string;
  at: string;
  /** The answer in words (`skipped`, a choice's label, text), never a picked-but-unsent one: this reply carried it. */
  value: string;
}

/** One comment of the reply being described: when it was written, and what it says (or the words it quotes). */
export interface InboxAnswerOrderAnnotation {
  id: string;
  at: string;
  text: string;
}

/**
 * An action the person took in the same review session, committed by another
 * reply: an answer, their words, or a comment, in the order they took them.
 * `body` exists when the action is `words` (their own words as sent); every
 * action names the thread and reply that carries it so an agent can read it
 * whole (`read_thread`), past any cut here.
 */
export interface InboxAnswerOrderAction {
  kind: 'answer' | 'words' | 'annotation';
  /** The action's original time, ISO-8601 UTC. */
  at: string;
  /** The thread it happened in. */
  thread_id: string;
  /** The thread's name, or its subject, or its id. */
  thread_name: string;
  /** The message the action is on (a question's message, or the reply for words). */
  message_id: string;
  /** The person's reply that carried it (a `msg_` id). */
  reply_id: string;
  /** When that reply was sent. */
  sent_at: string;
  /** The answer (`prompt -> value`), the words (their own, without the Inbox's answer sections), or the comment. */
  text: string;
  /** The words kept by a `words` action's `text` were cut. */
  cut?: true;
}

/**
 * What a reply tells its agent about the person's sitting (`InboxReplyCommand.review`,
 * read_thread's `thread.review_session`): this reply's own answer times and
 * content, and every other action the person took in the same session that
 * was committed by another reply, oldest first. Never an unsent draft.
 */
export interface InboxAnswerOrderDigest {
  /** The review session. */
  id: string;
  /** When the reply itself was written / sent (the session's own first action is in `at` for an earlier sibling). */
  at: string;
  /** This reply's answers, in the order picked, with their values. */
  answers: InboxAnswerOrderAnswer[];
  /** This reply's comments, in the order written. */
  annotations: InboxAnswerOrderAnnotation[];
  /** This reply's own words, when the person typed any (their draft's last save). */
  words_at: string | null;
  /** Other actions committed in the same session, oldest first (at most `INBOX_ANSWER_ORDER_OTHERS_MAX`). */
  others: InboxAnswerOrderAction[];
  /** How many other actions there are, `others` included. */
  others_total: number;
  /** True when `others_total` is greater than `others.length`: read the named threads for the rest. */
  others_cut?: true;
}

/** The answer in words, one line: a written answer, choices, a skipped question, never JSON. */
export function inboxAnswerWords(answer: unknown): string {
  if (!answer || typeof answer !== 'object') return '(no answer)';
  const a = answer as Record<string, unknown>;
  if (a.skipped) return 'skipped';
  const one = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
  const parts: string[] = [];
  if (Array.isArray(a.selected)) {
    for (const choice of a.selected) {
      const label = choice && typeof choice === 'object' ? one((choice as Record<string, unknown>).label) : one(choice);
      if (label) parts.push(label);
    }
  }
  const text = one(a.text);
  if (text) parts.push(text);
  const note = one(a.note);
  if (note) parts.push(`note: ${note}`);
  if (parts.length === 0) parts.push(one(a.other) || '(empty answer)');
  return parts.join('; ');
}

/** A comment's words for a digest: what the person wrote, else the words they quoted, else that it is a comment. */
export function inboxAnnotationWords(annotation: Record<string, unknown> | null | undefined): string {
  if (!annotation) return '(comment)';
  const text = typeof annotation.text === 'string' ? annotation.text.replace(/\s+/g, ' ').trim() : '';
  if (text) return text;
  const quote = typeof annotation.originalText === 'string' ? annotation.originalText.replace(/\s+/g, ' ').trim() : '';
  return quote ? `on "${quote}"` : '(comment)';
}

/** The person's own words in a sent reply (the answers and comments sections removed), one line, cut like a row. */
export function inboxAnswerOwnWords(message: { body: string; attachments?: unknown; reask?: unknown }): string {
  try {
    return inboxLastSentText(message as never);
  } catch {
    return '';
  }
}

/** Cut `text` at `INBOX_ANSWER_ORDER_TEXT_MAX` characters, at a word: the digest says where to read the rest. */
export function cutAnswerOrderText(text: string): { text: string; cut: boolean } {
  const folded = text.replace(/\r\n/g, '\n').trim();
  if (folded.length <= INBOX_ANSWER_ORDER_TEXT_MAX) return { text: folded, cut: false };
  const cut = folded.slice(0, INBOX_ANSWER_ORDER_TEXT_MAX);
  const space = cut.lastIndexOf(' ');
  return { text: (space > INBOX_ANSWER_ORDER_TEXT_MAX / 2 ? cut.slice(0, space) : cut).trimEnd(), cut: true };
}

/** The other threads the digest's cut actions name, for its read-the-rest line. */
function readMoreLine(digest: InboxAnswerOrderDigest): string {
  const threads = [...new Set(digest.others.map((action) => action.thread_id))];
  return threads.length > 0 ? ` Read the rest with read_thread ${threads.map((id) => `"${id}"`).join(', ')}.` : '';
}

/**
 * The wake and read line for a review session: what the person did, in the
 * order they did it, with their original times and the content of every
 * other committed action. Bounded (a digest keeps `INBOX_ANSWER_ORDER_OTHERS_MAX`
 * actions and `INBOX_ANSWER_ORDER_TEXT_MAX` characters each), and it says what
 * was cut and where to read it whole, so an agent is never handed a silently
 * shortened account.
 */
export function inboxAnswerOrderParagraph(digest: InboxAnswerOrderDigest, options: { threadId?: string } = {}): string {
  const lines: string[] = [];
  const own: string[] = [];
  for (const answer of digest.answers) own.push(`"${answer.key}" at ${answer.at}: ${answer.value}`);
  for (const annotation of digest.annotations) own.push(`comment ${annotation.id} at ${annotation.at}: ${annotation.text}`);
  const session = `Review session ${digest.id}`;
  const picked = digest.answers.map((a) => a.at).join(', ');
  const head = digest.words_at && picked
    ? `${session}: the person's answers were picked at ${picked}, and their words were written at ${digest.words_at}.`
    : digest.words_at
      ? `${session}: the person's words were written at ${digest.words_at}.`
      : `${session}: the person answered here at ${picked || digest.at}.`;
  lines.push(head);
  if (own.length > 0) lines.push(`Here, in the order answered: ${own.join('; ')}.`);
  if (digest.others.length > 0) {
    lines.push('Earlier and later in this same review session (oldest first; another thread may be the person changing their mind):');
    for (const action of digest.others) {
      const where = action.thread_id === options.threadId ? 'this thread' : `thread "${action.thread_name}" (${action.thread_id})`;
      const kind = action.kind === 'answer' ? 'answer' : action.kind === 'annotation' ? 'comment' : 'words';
      lines.push(`- ${action.at} · ${kind} · ${where} · sent ${action.sent_at} in ${action.reply_id}: ${action.text}${action.cut ? ' [cut; read_thread that thread for it whole]' : ''}`);
    }
  }
  if (digest.others_cut) lines.push(`(${digest.others_total - digest.others.length} more actions in this review session are not listed.${readMoreLine(digest)})`);
  return `[${lines.join('\n')}]`;
}

/**
 * The shorter line read_thread adds to a thread's header: the session and how
 * many actions it holds, with the other threads' actions in the same
 * order-preserving form. `null` when the thread's messages carry no session.
 */
export function inboxAnswerOrderReadLine(digest: InboxAnswerOrderDigest, threadId: string): string {
  const others = digest.others
    .map((action) => `${action.at} ${action.kind} in ${action.thread_id === threadId ? "this thread" : action.thread_id}${action.text ? `: ${action.text}` : ""}`)
    .join("; ");
  const more = digest.others_cut ? ` ${digest.others_total - digest.others.length} more; read the threads named above.` : "";
  return `Review session ${digest.id} (latest ${digest.at}).${others ? ` Other actions in this review session, oldest first: ${others}.` : ""}${more}`;
}
