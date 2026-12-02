/**
 * The list's Priority group, the person's side: which item a row offers, its
 * level and where Move up and Move down put it, and where a row goes back to
 * when it leaves. Pure.
 */

import { INBOX_PRIORITY_DEFAULT_LEVEL, INBOX_PRIORITY_GROUP, INBOX_SECTIONS, inboxRowArchived, type InboxListRow, type InboxListSection, type InboxPriorityLevel, type InboxPriorityPlace } from '@plannotator/core/inbox-types';
import { INBOX_SNOOZED_BAND } from '@plannotator/core/inbox-snooze';

/** What the Priority level menu offers for a thread: its level (null: not in Priority), and whether it can go up or down a place. */
export interface PriorityLevelsFor {
  level: InboxPriorityLevel | null;
  canUp: boolean;
  canDown: boolean;
}

/**
 * The thread header's Priority items (its ⋯): Add to Priority (`on` false) or Remove from Priority, and, where the
 * thread's Inbox keeps levels, the Priority level item (P0 to P3, Move up and Move down).
 */
export interface ThreadPriorityItems {
  on: boolean;
  onToggle: () => void;
  levels?: { shown: PriorityLevelsFor; onLevel: (level: InboxPriorityLevel) => void; onMove: (direction: 'up' | 'down') => void };
}

/**
 * The Priority level menu for a row, or null where it is not offered: the row's Inbox keeps no priority, or the row
 * is archived and not in Priority (as Add). A row in Priority from before levels is at the default level. Move up and
 * Move down follow the group as drawn (`shown`).
 */
export function priorityLevelsFor(row: Pick<InboxListRow, 'thread_id' | 'priority' | 'resolved_at' | 'back_from_archive'>, shown: readonly InboxListSection[] | null): PriorityLevelsFor | null {
  if (priorityAction(row) === null) return null;
  if (!row.priority) return { level: null, canUp: false, canDown: false };
  return { level: row.priority.level ?? INBOX_PRIORITY_DEFAULT_LEVEL, canUp: priorityMovePlace(shown, row.thread_id, 'up') !== null, canDown: priorityMovePlace(shown, row.thread_id, 'down') !== null };
}

/**
 * Where Move up (`up`) or Move down puts the thread: just before the row drawn
 * above it in Priority, or just after the one below, taking that row's level.
 * Null at the group's edge, and for a row not drawn in Priority.
 */
export function priorityMovePlace(shown: readonly InboxListSection[] | null, threadId: string, direction: 'up' | 'down'): InboxPriorityPlace | null {
  const rows = shown?.find((section) => section.id === INBOX_PRIORITY_GROUP.id)?.threads ?? [];
  const at = rows.findIndex((row) => row.thread_id === threadId);
  if (at < 0) return null;
  const other = rows[direction === 'up' ? at - 1 : at + 1];
  if (!other) return null;
  return direction === 'up' ? { before: other.thread_id } : { after: other.thread_id };
}

/**
 * Add to Priority or Remove from Priority for a row, or null where neither is
 * offered: a row from an Inbox that keeps no priority, and Add on an archived
 * row. A linked machine's row also needs that machine to take it
 * (`machineTakes(row, model, 'priority')`, which the callers ask).
 */
export function priorityAction(row: Pick<InboxListRow, 'priority' | 'resolved_at' | 'back_from_archive'>): 'priority-add' | 'priority-remove' | null {
  if (row.priority === undefined) return null;
  if (row.priority !== null) return 'priority-remove';
  return inboxRowArchived(row) ? null : 'priority-add';
}

/** The group a row returns to when it leaves Priority, for Remove's toast ("Back in Waiting on you"); null when unknown. */
export function priorityBackIn(row: InboxListRow | null | undefined): string | null {
  if (!row) return null;
  if (inboxRowArchived(row)) return 'Back in Archived';
  if (row.snoozed) return `Back in ${INBOX_SNOOZED_BAND.label}`;
  const label = INBOX_SECTIONS.find((section) => section.id === row.section)?.label;
  return label ? `Back in ${label}` : null;
}
