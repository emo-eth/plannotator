/**
 * Thread priority, the agent's side: send_message's `priority` field and the line its result adds. The agent's
 * mark is the person's own (store.setPriority): it shows in the Priority group and stays until the agent or the
 * person takes it out. A level (0 to 3) in place of `true` is the agent's first guess at how urgent the thread is.
 * It is used only while the thread is not in Priority yet: a level or place the thread already has (the person's, or
 * an earlier send's) is never changed by an agent (GRO-244).
 *
 * While the ranking is on (experimental `priority-ranking`), anything but a level writes the agent's item instead
 * (store.rankPriority), never the person's own mark, and read_thread's `priority_list` reads the ranked list.
 */

import { z } from "zod";
import { INBOX_HOST_NAMES, INBOX_PRIORITY_DEFAULT_LEVEL, INBOX_PRIORITY_LEVELS, INBOX_PRIORITY_URGENCIES, type InboxAuthor, type InboxLineBy, type InboxMessage, type InboxPriorityItemInput, type InboxPriorityLevel, type InboxRankedThread } from "@plannotator/core/inbox-types";
import { INBOX_PRIORITY_FIELD_DESCRIPTION } from "@plannotator/shared/inbox/connection";
import { checkPriorityItem, compareRanked, INBOX_PRIORITY_ITEM_DESCRIPTION, INBOX_PRIORITY_LEVEL_DESCRIPTION } from "@plannotator/shared/inbox/priority";
import { InboxError } from "@plannotator/shared/inbox/schema";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import type { FarMachine } from "./inbox-machine-agent-find";
import type { InboxMcpContext } from "./inbox-mcp";
import { farPriority } from "./inbox-mcp-far-find";
import { shortTime } from "./inbox-mcp-read";
import { okComplete, type ToolResult } from "./inbox-mcp-result";

/** send_message's `priority` field (approval "inbox-thread-priority"): a boolean, or a level 0 (P0) to 3 (P3). */
export const PRIORITY_FIELD = z.union([z.boolean(), z.number().int().min(0).max(3)]).describe(INBOX_PRIORITY_FIELD_DESCRIPTION);

export type AgentPriorityInput = boolean | number;

/** The thread's Priority after the send: out (`ranked`: an agent's item still ranks it), or in at `level`; `kept` when the agent's level was not used (the thread had one). */
export type AgentPriority = { on: false; ranked: boolean } | { on: true; level: InboxPriorityLevel; kept: boolean };

/** The same field while the ranking is on: an item, or (fork GRO-244) a first level for the person's own list. */
export const PRIORITY_ITEM_FIELD = z
  .union([
    z.boolean(),
    z.number().int().min(0).max(3),
    z
      .object({ why: z.string().min(1), urgency: z.enum(INBOX_PRIORITY_URGENCIES), blocks: z.array(z.string()).optional(), blocked_by: z.array(z.string()).optional() })
      .strict(),
  ])
  .describe(`${INBOX_PRIORITY_ITEM_DESCRIPTION} ${INBOX_PRIORITY_LEVEL_DESCRIPTION}`);

/** The result's line after `priority: true` or a level. */
export const INBOX_PRIORITY_IN_TEXT = " In the person's Priority.";

/** The result's line after `priority: false`. */
export const INBOX_PRIORITY_OUT_TEXT = " Out of the person's Priority.";

/** The result's line after `priority: false` on a thread an agent ranked. */
export const INBOX_PRIORITY_RANKED_TEXT = " Still in the Priority list: an agent ranked it there.";

/**
 * Marks or unmarks the thread the message landed in. `true` adds it at the default level; a level adds it at that
 * level. A thread already in Priority keeps its level and place. Null when the send passed no `priority`, or the store
 * refused (a thread the list does not draw); the send itself already went through.
 */
export function applyAgentPriority(store: InboxStore, threadId: string, priority: AgentPriorityInput | undefined): AgentPriority | null {
  if (priority === undefined) return null;
  try {
    if (priority === false) {
      store.setPriority(threadId, false, null);
      return { on: false, ranked: store.ranked(threadId) };
    }
    const had = store.priorities().threads.find((e) => e.thread_id === threadId);
    if (had) return { on: true, level: had.level, kept: priority !== true && priority !== had.level };
    if (priority === true) store.setPriority(threadId, true, null);
    else store.setPriorityLevel(threadId, priority, null);
    const added = store.priorities().threads.find((e) => e.thread_id === threadId);
    return { on: true, level: added?.level ?? INBOX_PRIORITY_DEFAULT_LEVEL, kept: false };
  } catch {
    return null;
  }
}

/** What taking an item back did: a pin, the person's or one an agent made before the ranking, keeps the thread there. */
export const unrankedLine = ({ had, pinned }: { had: boolean; pinned: boolean }): string =>
  `${had ? "Your item is out of the Priority list." : "You had no item in the Priority list."}${pinned ? " The thread is still pinned there; only the person can take that out." : ""}`;
/**
 * The line send_message's result adds after its PRs line: "" when the send passed no `priority`. With the thread in
 * Priority it names the level, and says so when the agent's level was not used.
 */
export function priorityLine(priority: AgentPriority | null): string {
  if (priority === null) return "";
  if (!priority.on) return priority.ranked ? INBOX_PRIORITY_RANKED_TEXT : INBOX_PRIORITY_OUT_TEXT;
  const short = INBOX_PRIORITY_LEVELS[priority.level]!.short;
  return priority.kept ? `${INBOX_PRIORITY_IN_TEXT} It stays ${short}: its level was set before, and an agent does not change it.` : `${INBOX_PRIORITY_IN_TEXT} Level ${short}.`;
}

/** The send's structured `priority` (in or out, as before) and `priority_level` while it is in Priority. */
export function priorityStructured(priority: AgentPriority | null): Record<string, unknown> {
  if (priority === null || (!priority.on && priority.ranked)) return {};
  return priority.on ? { priority: true, priority_level: priority.level, ...(priority.kept ? { priority_level_kept: true } : {}) } : { priority: false };
}

/** The ranking's side of a send: the item written or taken back, and the result's line. The message itself already went through. */
export function applyPriorityItem(store: InboxStore, message: InboxMessage, priority: boolean | InboxPriorityItemInput): { priority: boolean | null; line: string } {
  const threadId = message.thread_id;
  const { host, session, name, machine_name } = message.author as Extract<InboxAuthor, { kind: "agent" }>;
  const by: InboxLineBy = { ...(host ? { host } : {}), ...(session ? { session } : {}), ...(name ? { name } : {}), ...(machine_name ? { computer: machine_name } : {}) };
  try {
    if (priority === false) {
      return { priority: false, line: ` ${unrankedLine(store.unrankPriority(threadId, by))}` };
    }
    store.rankPriority(threadId, priority === true ? {} : checkPriorityItem(priority), by, message.id);
    const place = store.priorityRanking().findIndex((row) => row.thread_id === threadId) + 1;
    return { priority: true, line: place > 0 ? ` In the Priority list, place ${place} on this computer.` : " In the Priority list." };
  } catch (error) {
    return { priority: null, line: ` ${priority === false ? "Still" : "Not"} in the Priority list: ${error instanceof InboxError ? error.message : "it could not be written."}` };
  }
}

/** An item's outcome as the send's structured fields and line. */
export const priorityItemResult = ({ priority, line }: { priority: boolean | null; line: string }): { structured: Record<string, unknown>; line: string } => ({ structured: priority === null ? {} : { priority }, line });

type Row = InboxRankedThread & { yours?: true; machine?: FarMachine };

function rowText(row: Row, place: number): string {
  const who = row.by ? (row.by.name ?? (row.by.host ? INBOX_HOST_NAMES[row.by.host] : undefined) ?? "an agent") : null;
  const parts = [`${place}. ${row.thread_id} ${JSON.stringify(row.name)}`, row.machine ? `on ${row.machine.name}` : "", `in ${row.project}`, row.pinned ? (row.by_person ? "the person put it here" : "pinned") : "", row.urgency ?? "", `since ${shortTime(row.since)}`, who ? `by ${who}${row.yours ? " (you)" : ""}` : ""];
  const lines = [parts.filter(Boolean).join(" · ")];
  if (row.why) lines.push(`   Why: ${row.why}`);
  if (row.blocks.length > 0) lines.push(`   Blocks: ${row.blocks.join("; ")}`);
  if (row.blocked_by.length > 0) lines.push(`   Blocked by: ${row.blocked_by.join("; ")}`);
  return lines.join("\n");
}

/** read_thread's `priority_list`: this computer's ranking and every linked one's, in one order. */
export async function readPriorityList(context: InboxMcpContext, session: string | null): Promise<ToolResult> {
  const far = await farPriority(context);
  const rows: Row[] = [...context.store.priorityRanking(), ...(far?.rows ?? [])].sort(compareRanked).map((row) => (session && row.by?.session === session ? { ...row, yours: true as const } : row));
  const head = rows.length > 0 ? `${rows.length} in Priority, most pressing first.` : "Nothing is in Priority.";
  return okComplete([head, ...rows.map((row, i) => rowText(row, i + 1)), ...(far?.lines ?? [])].join("\n"), { priority: rows, ...(far?.lines.length ? { not_listed: far.lines } : {}), ...(far?.notRead.length ? { not_read: far.notRead } : {}) });
}
