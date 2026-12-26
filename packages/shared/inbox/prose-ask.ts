/**
 * Plannotator Inbox: an agent's message that asks the person for something in
 * prose, with no card to answer on (fork GRO-1006; James, 2026-12-26: "agents
 * sometimes ask questions/things of me in inbox threads but do not actually
 * give me action item cards. i need the cards"). send_message refuses it and
 * says how to write the card; `informational: true` sends words that only
 * look like an ask.
 *
 * Read as the person sees it: code, links, quotes and tables are not the
 * agent's own ask, so none of them is looked at. Pure: no I/O.
 */

import { INBOX_ACTION_EXAMPLE, parseInboxActionBlocks } from "@plannotator/core/inbox-actions";
import { parseInboxPlanBlock } from "@plannotator/core/inbox-plan-block";
import { parseInboxQuestionBlocks } from "@plannotator/core/inbox-questions";
import { parseInboxRunBlocks, parseInboxSecretBlocks } from "@plannotator/core/inbox-run-blocks";
import { forEachTopLevelLine } from "@plannotator/core/question-block";
import { questionOpenersWithText, questionOpenersWithTextText } from "./question-openers";
import { InboxError } from "./schema";

/** "Nothing here needs your input", "I'm not waiting on your answer": said of an ask, not one. */
const NOT_NEGATED = String.raw`(?<!(?:\b(?:no|not|nothing|nobody|never|none)|n't)(?:\s+(?!(?:and|but|so|until|unless|because|since)\b)[\w'-]+){0,4}\s+)`;

const ASK_PHRASES = [
  String.raw`please\s+(?:confirm|approve|review|choose|pick|decide|advise|reply|respond|answer|verify|check|test|sign|merge|run|restart|install|open|send|share|provide|grant|give|tell|say|let)`,
  String.raw`(?<!\byou\s+)let\s+me\s+know`,
  String.raw`want\s+me\s+to`,
  // "Should I hit the limit, I'll stop" is an if, not a question.
  String.raw`should\s+i(?!\s+(?:need|hit|find|ever|run\s+into))`,
  String.raw`do\s+you\s+want`,
  String.raw`(?:can|could|would)\s+you`,
  String.raw`which\s+option(?!\s+(?:you|was|is|were)\b)`,
  String.raw`(?<!\b(?:per|on|after|following|by|from|made)\s+)your\s+call`,
  String.raw`${NOT_NEGATED}needs?\s+your`,
  String.raw`${NOT_NEGATED}waiting\s+(?:on|for)\s+(?:you|your)`,
  String.raw`(?:give|need)\s+(?:me\s+)?(?:the|your|a)\s+go[-\s]ahead`,
  String.raw`say\s+the\s+word`,
  String.raw`tell\s+me\s+(?:if|whether|which)`,
  String.raw`up\s+to\s+you`,
];
/** A question mark that ends words (never `?foo=bar` or a lone `?`), or a phrase that asks without one. */
const ASK_RE = new RegExp(String.raw`[\p{L}\p{N})\]*_'][ ]?(?:[?؟](?=[\s)\]*_"'!?.,;:…]|$)|？)|\b(?:${ASK_PHRASES.join("|")})\b`, "iu");

/** A quoted line, also inside a list item, or a table's row. */
const NOT_OWN_WORDS_RE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?[>|]/;
/** "## What changed?": a section's title, answered under it. */
const TITLE_QUESTION_RE = /^\s*#{1,6}\s+(?:what|why|how|when|where)\b[^?]*\?\s*#*\s*$/i;

/** The line without its code, links, addresses, tags and quoted words; each leaves an `x`, so a `?` after one still ends words. */
const ownWords = (line: string): string =>
  line
    .replace(/[‘’]/g, "'")
    .replace(/`+[^`]+`+/g, "x")
    .replace(/!?\[[^[\]]*\](?:\([^()]*\)|\[[^[\]]*\])/g, "x")
    .replace(/<[^<>]*>/g, "")
    .replace(/\b(?:https?:\/\/|www\.)\S*[^\s?!.,;:)\]'"*_]/gi, "x")
    .replace(/"[^"]*"|“[^”]*”/g, "x");

/** The first line of `body` that asks the person for something in the agent's own prose, or null. */
export function inboxProseAsk(body: string): string | null {
  const lines: string[] = [];
  const read: string[] = [];
  let tildes = false;
  forEachTopLevelLine(body, { frontmatter: false }, (line) => {
    const fence = line.trimStart().startsWith("~~~");
    if (fence) tildes = !tildes;
    lines.push(line);
    read.push(fence || tildes || NOT_OWN_WORDS_RE.test(line) ? "" : TITLE_QUESTION_RE.test(line) ? ownWords(line).replaceAll("?", "") : ownWords(line));
  });
  const text = read.join("\n");
  const at = ASK_RE.exec(text);
  return at ? lines[text.slice(0, at.index).split("\n").length - 1]!.trim() : null;
}

/** A block the person answers or acts on in the window. */
const hasCard = (body: string): boolean =>
  parseInboxQuestionBlocks(body).length > 0 ||
  parseInboxActionBlocks(body).length > 0 ||
  parseInboxPlanBlock(body) !== null ||
  parseInboxRunBlocks(body).length > 0 ||
  parseInboxSecretBlocks(body).length > 0;

const QUESTION_EXAMPLE = [
  ":::question",
  "Send the v1 shutdown email today?",
  "",
  "It goes to the 1,240 accounts that used v1 this month and can't be unsent.",
  "",
  "- [ ] Send it today",
  "- [ ] Wait until the guide is done",
  "",
  "Recommended: Wait until the guide is done",
  ":::",
].join("\n");

/** Why `body` is refused, or null when it may go: it asks nothing in prose, it has a card, or the agent says it is informational. */
export function inboxProseAskRefusal(input: { body?: unknown; informational?: unknown }): string | null {
  if (input.informational === true || typeof input.body !== "string") return null;
  const ask = inboxProseAsk(input.body);
  if (ask === null || hasCard(input.body)) return null;
  const line = ask.length > 160 ? `${ask.slice(0, 159)}…` : ask;
  return [
    `body: it asks the person for something in prose (${JSON.stringify(line)}) and has no card, so nothing was sent. The person answers on cards. Write the ask as a block in \`body\`, then send again.${questionOpenersWithTextText(questionOpenersWithText(input.body))}`,
    `A choice, a yes or no, or an open answer (\`:::question-text\`, no choices):\n\n${QUESTION_EXAMPLE}`,
    `A step only the person can do, outside this chat:\n\n${INBOX_ACTION_EXAMPLE}`,
    "Only when you want nothing from the person and the words just read like an ask (or are the person's own, passed on to another agent): reword them, or pass `informational: true`. Never pass it to get a real ask through.",
  ].join("\n\n");
}

/** Refuses a send whose body asks in prose with no card. */
export function refuseInboxProseAsk(input: { body?: unknown; informational?: unknown }): void {
  const refusal = inboxProseAskRefusal(input);
  if (refusal !== null) throw new InboxError("validation_error", refusal, { field: "body" });
}
