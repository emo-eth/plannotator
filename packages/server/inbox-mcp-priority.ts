/**
 * Thread priority, the agent's side: send_message's `priority` field and the line its result adds. The agent's
 * mark is the person's own (store.setPriority): it shows in the Priority group and stays until the agent or the
 * person takes it out. A level (0 to 3) in place of `true` is the agent's first guess at how urgent the thread is.
 * It is used only while the thread is not in Priority yet: a level or place the thread already has (the person's, or
 * an earlier send's) is never changed by an agent (GRO-244).
 */

import { z } from "zod";
import { INBOX_PRIORITY_DEFAULT_LEVEL, INBOX_PRIORITY_LEVELS, type InboxPriorityLevel } from "@plannotator/core/inbox-types";
import { INBOX_PRIORITY_FIELD_DESCRIPTION } from "@plannotator/shared/inbox/connection";
import type { InboxStore } from "@plannotator/shared/inbox/store";

/** send_message's `priority` field (approval "inbox-thread-priority"): a boolean, or a level 0 (P0) to 3 (P3). */
export const PRIORITY_FIELD = z.union([z.boolean(), z.number().int().min(0).max(3)]).describe(INBOX_PRIORITY_FIELD_DESCRIPTION);

export type AgentPriorityInput = boolean | number;

/** The thread's Priority after the send: out, or in at `level`; `kept` when the agent's level was not used (the thread had one). */
export type AgentPriority = { on: false } | { on: true; level: InboxPriorityLevel; kept: boolean };

/** The result's line after `priority: true` or a level. */
export const INBOX_PRIORITY_IN_TEXT = " In the person's Priority.";

/** The result's line after `priority: false`. */
export const INBOX_PRIORITY_OUT_TEXT = " Out of the person's Priority.";

/**
 * Marks or unmarks the thread the message landed in. `true` adds it at the default level; a level adds it at that
 * level. A thread already in Priority keeps its level and place. Null when the send passed no `priority`, or the store
 * refused (a thread the list does not draw); the send itself already went through.
 */
export function applyAgentPriority(store: InboxStore, threadId: string, priority: AgentPriorityInput | undefined): AgentPriority | null {
  if (priority === undefined) return null;
  try {
    if (priority === false) {
      store.setPriority(threadId, false);
      return { on: false };
    }
    const had = store.priorities().threads.find((e) => e.thread_id === threadId);
    if (had) return { on: true, level: had.level, kept: priority !== true && priority !== had.level };
    if (priority === true) store.setPriority(threadId, true);
    else store.setPriorityLevel(threadId, priority);
    const added = store.priorities().threads.find((e) => e.thread_id === threadId);
    return { on: true, level: added?.level ?? INBOX_PRIORITY_DEFAULT_LEVEL, kept: false };
  } catch {
    return null;
  }
}

/**
 * The line send_message's result adds after its PRs line: "" when the send passed no `priority`. With the thread in
 * Priority it names the level, and says so when the agent's level was not used.
 */
export function priorityLine(priority: AgentPriority | null): string {
  if (priority === null) return "";
  if (!priority.on) return INBOX_PRIORITY_OUT_TEXT;
  const short = INBOX_PRIORITY_LEVELS[priority.level]!.short;
  return priority.kept ? `${INBOX_PRIORITY_IN_TEXT} It stays ${short}: its level was set before, and an agent does not change it.` : `${INBOX_PRIORITY_IN_TEXT} Level ${short}.`;
}

/** The send's structured `priority` (in or out, as before) and `priority_level` while it is in Priority. */
export function priorityStructured(priority: AgentPriority | null): Record<string, unknown> {
  if (priority === null) return {};
  return priority.on ? { priority: true, priority_level: priority.level, ...(priority.kept ? { priority_level_kept: true } : {}) } : { priority: false };
}
