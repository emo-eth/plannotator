/**
 * The list's state tabs (GRO-509): Needs you | Working | Stalled | Finished | Rejected | All, above the rows. The choice
 * is kept in a cookie like the list's other choices (listGroups.ts). Needs you, Working and Stalled narrow the live
 * list by each row's state (`inboxRowLifecycleState`); All is the whole live list; Finished and Rejected draw archived
 * rows read from the server (components/LifecycleArchived.tsx), so the live list is not filtered for them.
 */
import { useSyncExternalStore } from 'react';
import { INBOX_LIFECYCLE_LABELS, inboxRowLifecycleState, type InboxLifecycleState } from '@plannotator/core/inbox-lifecycle';
import { inboxRowArchived, type InboxListRow, type InboxListSection } from '@plannotator/core/inbox-types';
import { storage } from '@plannotator/ui/utils/storage';

export const LIFECYCLE_TAB_COOKIE = 'plannotator-inbox-lifecycle-tab';

export type LifecycleTab = InboxLifecycleState | 'all';
export const LIFECYCLE_TABS: readonly LifecycleTab[] = ['action', 'working', 'stalled', 'finished', 'rejected', 'all'];
export const LIFECYCLE_TAB_LABELS: Readonly<Record<LifecycleTab, string>> = { ...INBOX_LIFECYCLE_LABELS, all: 'All' };
export const LIFECYCLE_EMPTY: Readonly<Record<InboxLifecycleState, string>> = {
  action: 'Nothing needs you.',
  working: 'Nothing working.',
  stalled: 'Nothing stalled.',
  finished: 'Nothing finished.',
  rejected: 'Nothing rejected.',
};

/** The tabs whose rows are the live list's, narrowed by state. */
export const isLiveStateTab = (tab: LifecycleTab): tab is 'action' | 'working' | 'stalled' => tab === 'action' || tab === 'working' || tab === 'stalled';
/** The tabs whose rows are read from the archived route. */
export const isArchivedTab = (tab: LifecycleTab): tab is 'finished' | 'rejected' => tab === 'finished' || tab === 'rejected';

/** The cookie's value as a tab; missing or anything else is Needs you. */
export function parseLifecycleTab(raw: string | null): LifecycleTab {
  return (LIFECYCLE_TABS as readonly string[]).includes(raw ?? '') ? (raw as LifecycleTab) : 'action';
}

/**
 * The sections with only the rows the tab holds (Needs you, Working, Stalled; the Priority and Snoozed groups too). The
 * other tabs return the sections as they are. A section that loses nothing keeps its identity.
 */
export function filterLifecycleSections(sections: readonly InboxListSection[], tab: LifecycleTab, now: number): InboxListSection[] {
  if (!isLiveStateTab(tab)) return sections as InboxListSection[];
  return sections.map((section) => {
    const threads = section.threads.filter((row) => inboxRowLifecycleState(row, now) === tab);
    return threads.length === section.threads.length ? section : { ...section, threads };
  });
}

export type LifecycleCounts = Readonly<Record<'action' | 'working' | 'stalled' | 'all', number>>;

/** The live rows per tab: the Snoozed band and rows already archived are not counted (they are not on the list). */
export function lifecycleCounts(sections: readonly InboxListSection[], now: number): LifecycleCounts {
  const counts = { action: 0, working: 0, stalled: 0, all: 0 };
  for (const section of sections) {
    if (section.id === 'snoozed') continue;
    for (const row of section.threads) {
      if (inboxRowArchived(row)) continue;
      counts.all += 1;
      const state = inboxRowLifecycleState(row, now);
      if (state === 'action' || state === 'working' || state === 'stalled') counts[state] += 1;
    }
  }
  return counts;
}

/** The threads whose state differs between the list on screen and the list just read (a mark from another window). */
export function lifecycleChangedRows(shown: readonly InboxListSection[], latest: readonly InboxListSection[]): string[] {
  const fresh = new Map<string, InboxListRow>();
  for (const section of latest) for (const row of section.threads) fresh.set(row.thread_id, row);
  const out: string[] = [];
  for (const section of shown) {
    if (section.id === 'snoozed') continue;
    for (const row of section.threads) {
      const next = fresh.get(row.thread_id);
      if (next && next.lifecycle?.state !== row.lifecycle?.state) out.push(row.thread_id);
    }
  }
  return out;
}

const listeners = new Set<() => void>();
// The last value written, only while storage did not keep it (cookies blocked): the choice still holds until a reload.
let written: string | null = null;
const read = () => storage.getItem(LIFECYCLE_TAB_COOKIE) ?? written;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

function write(tab: LifecycleTab): void {
  if (tab === 'action') storage.removeItem(LIFECYCLE_TAB_COOKIE);
  else storage.setItem(LIFECYCLE_TAB_COOKIE, tab);
  written = parseLifecycleTab(storage.getItem(LIFECYCLE_TAB_COOKIE)) === tab ? null : tab;
  for (const listener of [...listeners]) listener();
}

/** The tab on this browser and its setter. `remember: false` (the onboarding tour): always All, never written. */
export function useLifecycleTab(remember = true): readonly [LifecycleTab, (tab: LifecycleTab) => void] {
  const raw = useSyncExternalStore(subscribe, read, () => null);
  return [remember ? parseLifecycleTab(raw) : 'all', write];
}

/** Tests only: choose a tab where cookies are not kept (a DOM test's about:blank page): the page's own copy holds it. */
export function chooseLifecycleTabForTests(tab: LifecycleTab): void {
  written = tab;
  for (const listener of [...listeners]) listener();
}

/** Tests only: forget the choice (the cookie and the page's own copy). */
export function resetLifecycleTabForTests(): void {
  storage.removeItem(LIFECYCLE_TAB_COOKIE);
  written = null;
  for (const listener of [...listeners]) listener();
}
