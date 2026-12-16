/**
 * The list's Priority group, the person's side: which item a row offers, its
 * level and where Move up and Move down put it, and where a row goes back to
 * when it leaves. Pure.
 */

import { INBOX_PRIORITY_DEFAULT_LEVEL, INBOX_PRIORITY_GROUP, INBOX_SECTIONS, inboxRowArchived, type InboxListRow, type InboxListSection, type InboxPriorityLevel, type InboxPriorityPlace } from '@plannotator/core/inbox-types';
import { INBOX_SNOOZED_BAND } from '@plannotator/core/inbox-snooze';
import { machineTakes, type MachinesModel } from './machines';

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
 * above it on its own machine, or just after the one below, taking its level.
 * Null at the group's edge, and for a row not drawn in Priority.
 */
export function priorityMovePlace(shown: readonly InboxListSection[] | null, threadId: string, direction: 'up' | 'down'): InboxPriorityPlace | null {
  const rows = shown?.find((section) => section.id === INBOX_PRIORITY_GROUP.id)?.threads ?? [];
  const at = rows.findIndex((row) => row.thread_id === threadId);
  if (at < 0) return null;
  const machine = rows[at]!.machine ?? null;
  const step = direction === 'up' ? -1 : 1;
  for (let i = at + step; i >= 0 && i < rows.length; i += step) {
    const other = rows[i]!;
    if ((other.machine ?? null) === machine) return direction === 'up' ? { before: other.thread_id } : { after: other.thread_id };
  }
  return null;
}

/**
 * The open thread's header items (`ThreadPriorityItems`) from its list row, or undefined where none is offered: no
 * row, or the row's machine does not take `priority` (`takes`). The level item needs `priority-levels` too.
 */
export function threadPriorityItems(
  row: InboxListRow | null,
  shown: readonly InboxListSection[] | null,
  takes: (mark: 'priority' | 'priority-levels') => boolean,
  write: { set: (on: boolean) => void; level: (level: InboxPriorityLevel) => void; move: (place: InboxPriorityPlace) => void },
): ThreadPriorityItems | undefined {
  const action = row && takes('priority') ? priorityAction(row) : null;
  if (!row || !action) return undefined;
  const levels = takes('priority-levels') ? priorityLevelsFor(row, shown) : null;
  const onMove = (direction: 'up' | 'down') => {
    const place = priorityMovePlace(shown, row.thread_id, direction);
    if (place) write.move(place);
  };
  return { on: action === 'priority-remove', onToggle: () => write.set(action === 'priority-add'), ...(levels ? { levels: { shown: levels, onLevel: write.level, onMove } } : {}) };
}

/** The list's Priority order as the row menu and a drag read it (RowMenu.tsx, listDrops.tsx). */
export interface PriorityOrder {
  /** The rows drawn in Priority, in order. */
  rows: readonly InboxListRow[];
  /** Whether a row's Inbox keeps levels and the order (a linked machine's: mark `priority-levels`). */
  takes: (row: InboxListRow) => boolean;
  /** The row menu's Priority level item for a row, or null where it is not offered. */
  levelsOf: (row: InboxListRow) => PriorityLevelsFor | null;
  setLevel: (row: InboxListRow, level: InboxPriorityLevel) => unknown;
  /** Move up or Move down: next to the row drawn above or below. */
  step: (row: InboxListRow, direction: 'up' | 'down') => void;
  /** Just before or after another thread in Priority (a drag). */
  move: (row: InboxListRow, place: InboxPriorityPlace) => unknown;
}

/** The window's level and place writes (priorityWrites.ts). */
export interface PriorityOrderWrites {
  level: (row: InboxListRow, level: InboxPriorityLevel) => unknown;
  move: (row: InboxListRow, place: InboxPriorityPlace) => unknown;
}

/** The list's `PriorityOrder` over its drawn groups (`shown`), or undefined where the window writes no levels. A
 *  linked machine's row takes levels and the order only when that machine has `priority-levels` (`machines`). */
export function priorityOrder(shown: readonly InboxListSection[], machines: MachinesModel | undefined, writes: PriorityOrderWrites | undefined): PriorityOrder | undefined {
  if (!writes) return undefined;
  const takes = (row: InboxListRow) => !machines || machineTakes(row, machines, 'priority-levels');
  return {
    rows: shown.find((section) => section.id === INBOX_PRIORITY_GROUP.id)?.threads ?? [],
    takes,
    levelsOf: (row) => (takes(row) ? priorityLevelsFor(row, shown) : null),
    setLevel: writes.level,
    step: (row, direction) => {
      const place = priorityMovePlace(shown, row.thread_id, direction);
      if (place) void writes.move(row, place);
    },
    move: writes.move,
  };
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
