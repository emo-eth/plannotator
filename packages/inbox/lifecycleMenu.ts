/**
 * The lifecycle items of the row menu and the open thread's ⋯ (GRO-509): Mark finished, Mark rejected, Mark working,
 * Mark stalled, and Clear state while a mark stands. Which a row offers, their words, and the context the thread's
 * menu reads the window's write from (the write is data/actions/lifecycle.ts). Pure but for the context.
 */
import { createContext } from 'react';
import { inboxRowLifecycleState, type InboxLifecycleMark } from '@plannotator/core/inbox-lifecycle';
import type { InboxListRow } from '@plannotator/core/inbox-types';
import type { IconName } from './icons';
import { machineOf, selfMachineId } from './inboxUrl';

export type LifecycleAct = 'mark-finished' | 'mark-rejected' | 'mark-working' | 'mark-stalled' | 'clear-state';

/** What each item says, its icon, the mark it writes (null: Clear state), and the toast's lead. */
export const LIFECYCLE_ACTS: Record<LifecycleAct, { label: string; icon: IconName; state: InboxLifecycleMark | null; lead: string }> = {
  'mark-finished': { label: 'Mark finished', icon: 'checkCircle', state: 'finished', lead: 'Marked finished' },
  'mark-rejected': { label: 'Mark rejected', icon: 'xCircle', state: 'rejected', lead: 'Marked rejected' },
  'mark-working': { label: 'Mark working', icon: 'refresh', state: 'working', lead: 'Marked working' },
  'mark-stalled': { label: 'Mark stalled', icon: 'clock', state: 'stalled', lead: 'Marked stalled' },
  'clear-state': { label: 'Clear state', icon: 'minus', state: null, lead: 'State cleared' },
};

export const isLifecycleAct = (action: string): action is LifecycleAct => Object.hasOwn(LIFECYCLE_ACTS, action);

/**
 * The items a row offers now, in order: every mark but the state the row is in, and Clear state when a mark stands.
 * A linked machine's row offers none (its lifecycle is kept on that machine).
 */
export function lifecycleActs(row: InboxListRow, now: number): LifecycleAct[] {
  if ((row.machine && row.machine !== selfMachineId()) || machineOf(row.thread_id)) return [];
  const state = inboxRowLifecycleState(row, now);
  const acts = (Object.keys(LIFECYCLE_ACTS) as LifecycleAct[]).filter((act) => act !== 'clear-state' && LIFECYCLE_ACTS[act].state !== state);
  if (row.lifecycle?.mark) acts.push('clear-state');
  return acts;
}

/** What the open thread's ⋯ needs from the window: the thread's list row (archived ones too), and the write. */
export interface LifecycleHost {
  rowOf: (threadId: string) => InboxListRow | null;
  mark: (row: Pick<InboxListRow, 'thread_id' | 'subject'>, act: LifecycleAct) => unknown;
}

export const LifecycleContext = createContext<LifecycleHost | null>(null);

/** The open thread's ⋯ items: what its row offers now (read only while the menu is open), and the row. */
export function threadLifecycleActs(host: LifecycleHost | null, threadId: string, open: boolean): { row: InboxListRow; acts: LifecycleAct[] } | null {
  const row = open && host ? host.rowOf(threadId) : null;
  if (!row) return null;
  const acts = lifecycleActs(row, Date.now());
  return acts.length > 0 ? { row, acts } : null;
}
