/**
 * The list's state tabs, as data (lifecycleView.ts).
 *
 * What this catches: a tab that holds a row of another state; a Priority or Snoozed row that escapes the filter; All
 * that narrows; counts that include the Snoozed band or an archived row; a cookie that is not read back (or a stray
 * value that is not ignored); a mark from another window that does not name the thread whose state moved.
 */
import { afterEach, expect, test } from 'bun:test';
import type { InboxListRow, InboxListSection } from '@plannotator/core/inbox-types';
import { filterLifecycleSections, lifecycleChangedRows, lifecycleCounts, parseLifecycleTab, LIFECYCLE_TABS, resetLifecycleTabForTests } from './lifecycleView';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const HOUR = 3_600_000;

function row(id: string, extra: Partial<InboxListRow> = {}): InboxListRow {
  return {
    thread_id: id,
    project_id: 'prj_a',
    subject: id,
    created_at: '2026-11-01T10:00:00.000Z',
    last_at: new Date(NOW - HOUR).toISOString(),
    resolved_at: null,
    questions: { open: 0, picked: 0, stopped: false, holds_up: [], prompt: null },
    section: 'quiet',
    ...extra,
  } as InboxListRow;
}

const asking = (id: string) => row(id, { questions: { open: 1, picked: 0, stopped: false, holds_up: [], prompt: null } as InboxListRow['questions'] });
const working = (id: string) => row(id);
const stalled = (id: string) => row(id, { last_at: new Date(NOW - 72 * HOUR).toISOString() });

const SECTIONS: InboxListSection[] = [
  { id: 'priority', label: 'Priority', threads: [asking('p_ask'), working('p_work')] },
  { id: 'waiting', label: 'Waiting on you', threads: [asking('w_ask')] },
  { id: 'quiet', label: 'Quiet', threads: [working('q_work'), stalled('q_stall'), asking('q_ask')] },
  { id: 'snoozed', label: 'Snoozed', threads: [stalled('z_stall'), asking('z_ask')] },
];
const ids = (sections: readonly InboxListSection[]) => sections.map((s) => `${s.id}:${s.threads.map((r) => r.thread_id).join(',')}`);

afterEach(() => resetLifecycleTabForTests());

test('each live tab keeps only its state, in every group, the Priority and Snoozed ones too', () => {
  expect(ids(filterLifecycleSections(SECTIONS, 'action', NOW))).toEqual(['priority:p_ask', 'waiting:w_ask', 'quiet:q_ask', 'snoozed:z_ask']);
  expect(ids(filterLifecycleSections(SECTIONS, 'working', NOW))).toEqual(['priority:p_work', 'waiting:', 'quiet:q_work', 'snoozed:']);
  expect(ids(filterLifecycleSections(SECTIONS, 'stalled', NOW))).toEqual(['priority:', 'waiting:', 'quiet:q_stall', 'snoozed:z_stall']);
});

test('All, Finished and Rejected leave the live sections as they are', () => {
  for (const tab of ['all', 'finished', 'rejected'] as const) expect(filterLifecycleSections(SECTIONS, tab, NOW)).toBe(SECTIONS);
});

test("the server's lifecycle on a row wins over the state its facts would give", () => {
  const marked = row('m', { lifecycle: { state: 'stalled', mark: { state: 'stalled', at: '2026-11-30T00:00:00.000Z', by: 'person' }, moved_at: '2026-11-30T00:00:00.000Z' } as InboxListRow['lifecycle'] });
  const sections: InboxListSection[] = [{ id: 'quiet', label: 'Quiet', threads: [marked] }];
  expect(ids(filterLifecycleSections(sections, 'working', NOW))).toEqual(['quiet:']);
  expect(ids(filterLifecycleSections(sections, 'stalled', NOW))).toEqual(['quiet:m']);
});

test('counts are the live rows per tab: the Snoozed band and archived rows are not counted', () => {
  const archived = row('gone', { resolved_at: '2026-11-30T00:00:00.000Z' });
  const sections = [...SECTIONS, { id: 'quiet' as const, label: 'Quiet', threads: [archived] }];
  expect(lifecycleCounts(sections, NOW)).toEqual({ action: 3, working: 2, stalled: 1, all: 6 });
});

test('the cookie value is read back, and anything else is Needs you', () => {
  for (const tab of LIFECYCLE_TABS) expect(parseLifecycleTab(tab)).toBe(tab);
  expect(parseLifecycleTab(null)).toBe('action');
  expect(parseLifecycleTab('everything')).toBe('action');
});

test('a mark from another window names the thread whose state moved, and no other', () => {
  const lifecycle = (state: 'action' | 'working') => ({ state, moved_at: '2026-12-01T00:00:00.000Z' }) as InboxListRow['lifecycle'];
  const shown: InboxListSection[] = [{ id: 'quiet', label: 'Quiet', threads: [row('a', { lifecycle: lifecycle('working') }), row('b', { lifecycle: lifecycle('working') })] }];
  const latest: InboxListSection[] = [{ id: 'quiet', label: 'Quiet', threads: [row('a', { lifecycle: lifecycle('action') }), row('b', { lifecycle: lifecycle('working') }), row('c')] }];
  expect(lifecycleChangedRows(shown, latest)).toEqual(['a']);
});
