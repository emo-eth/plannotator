/**
 * The Done pile in the window's list (held.ts `listGroups`, listView.ts `flatRows`, DoneEnd.tsx): a done row leaves
 * its group for the Done band under the Snoozed band, the latest to end first; a held row drawn there stays while the
 * person reads; a row that came back returns to its group; Simple list's run leaves Done rows out; the band's words.
 */
import { describe, expect, test } from 'bun:test';
import type { InboxRowDone } from '@plannotator/core/inbox-types';
import type { InboxListRow, InboxListSection, InboxSectionId } from '@plannotator/core/inbox-types';
import { doneAt, doneRowsOf, doneSections, heldNotice, listGroups as groupAt, outsideDone, settleOwn, settlesOnBack, shownAfter } from './held';
import { flatRows } from './listView';
import { inboxTabCount } from './tabCount';

const T = '2026-12-09T10:00:00.000Z';
const at = (minutes: number) => new Date(Date.parse(T) + minutes * 60_000).toISOString();
const merged = (n: number, end = T): InboxRowDone => ({ at: end, end_known: true as const, how: { kind: 'pulls', merged: [`github.com/acme/harbor#${n}`], closed: [] } });

function row(id: string, section: InboxSectionId, extra: Partial<InboxListRow> = {}): InboxListRow {
  return {
    thread_id: id,
    project: { id: 'prj_1', name: 'harbor' },
    section,
    last_at: at(-90),
    last_agent_at: at(-90),
    last_author: 'agent',
    sent: null,
    unseen: 0,
    unread: false,
    answered_not_sent: false,
    questions: { open: 0, picked: 0, stopped: false, holds_up: [], prompt: null },
    priority: null,
    snoozed: null,
    resolved_at: null,
    ...extra,
  } as InboxListRow;
}
const model = (rows: InboxListRow[], snoozed: InboxListRow[] = []) => ({
  sections: (['new', 'sent', 'quiet'] as const).map((id) => ({ id, label: id, threads: rows.filter((r) => r.section === id) })),
  snoozed,
});
const listGroups = (input: ReturnType<typeof model>) => groupAt(input, Date.parse(T));
const ids = (groups: InboxListSection[], id: string) => groups.find((g) => g.id === id)?.threads.map((r) => r.thread_id);

describe('listGroups: the Done band', () => {
  test('done rows leave Quiet and Sent for the band under Snoozed, the latest to end first', () => {
    const groups = listGroups(
      model(
        [row('a', 'quiet', { done: merged(1, at(-60)) }), row('b', 'sent', { done: merged(2) }), row('c', 'quiet'), row('d', 'new', { unread: true, unseen: 1, done: merged(3) })],
        [row('z', 'quiet', { snoozed: { until: at(600), at: T } })],
      ),
    );
    expect(groups.map((g) => g.id)).toEqual(['priority', 'new', 'working', 'stalled', 'snoozed', 'done']);
    expect(ids(groups, 'done')).toEqual(['b', 'd', 'a']);
    expect(ids(groups, 'working')).toEqual(['c']);
  });

  test('a done row that news has come back on is no longer in the band', () => {
    const groups = listGroups(model([row('a', 'quiet', { unread: true, done: { ...merged(1), answer_unread: true } })]));
    expect(ids(groups, 'working')).toEqual(['a']);
    expect(ids(groups, 'done')).toEqual([]);
  });

  test('a held row drawn in Done stays there while the person reads; Back moves one that came back', () => {
    const shown = listGroups(model([row('a', 'quiet', { done: merged(1) })]));
    // The person's own read elsewhere settles the list: the row the read still shows done stays in the band.
    expect(ids(settleOwn(shown, listGroups(model([row('a', 'quiet', { done: merged(1) })]))), 'done')).toEqual(['a']);
    const back = row('a', 'sent', { unread: true, done: { ...merged(1), answer_unread: true }, last_author: 'person', last_at: at(5) });
    expect(ids(settleOwn(shown, listGroups(model([back]))), 'working')).toEqual(['a']);
    expect(settlesOnBack(shown, back)).toBe(true);
  });
});

describe("Simple list's run", () => {
  test('leaves the Done band out, as the Snoozed band', () => {
    const groups = listGroups(model([row('a', 'quiet', { done: merged(1) }), row('c', 'quiet')], [row('z', 'quiet', { snoozed: { until: at(600), at: T } })]));
    expect(flatRows(groups, null, { epoch: 0, keep: null }).rows.map((r) => r.row.thread_id)).toEqual(['c']);
  });
});

describe('the Done list and every other', () => {
  const unread = (id: string, extra: Partial<InboxListRow> = {}) => row(id, 'new', { unread: true, unseen: 1, last_agent_at: at(-20), ...extra });
  test('its rows are in it alone, each still in its own section there, read by when they ended', () => {
    const groups = listGroups(model([unread('u', { last_agent_at: at(-20), done: merged(1, at(-9)) }), row('q', 'quiet', { done: merged(2) }), unread('n')]));
    expect(doneRowsOf(groups).map((r) => r.thread_id)).toEqual(['q', 'u']);
    expect(ids(doneSections(groups), 'new')).toEqual(['u']);
    expect(ids(doneSections(groups), 'quiet')).toEqual(['q']);
    expect(outsideDone(groups).flatMap((g) => g.threads).map((r) => r.thread_id)).toEqual(['n']);
    expect(flatRows(doneSections(groups), null, { epoch: 0, keep: null, by: doneAt }).rows.map((r) => r.row.thread_id)).toEqual(['q', 'u']);
  });

  test('an agent writing in one brings it back as any news: behind "N new", in the tab\'s count, then in its own place by its time', () => {
    const before = listGroups(model([row('a', 'quiet', { done: merged(1) }), row('q', 'quiet')]));
    const after = listGroups(model([unread('a', { last_agent_at: at(-10), done: { ...merged(1), answer_unread: true } }), row('q', 'quiet')]));
    expect(outsideDone(before).flatMap((g) => g.threads).some((r) => r.thread_id === 'q')).toBe(true);
    expect(heldNotice(before, after).count).toBe(1);
    expect(inboxTabCount(model([unread('a', { done: { ...merged(1), answer_unread: true } })]).sections)).toBe(1);
    const shown = shownAfter(before, after, { adopt: true, keep: null, open: null, gone: new Set() });
    expect(ids(shown, 'working')).toContain('a');
    expect(doneRowsOf(shown)).toEqual([]);
  });

  test('one that ends leaves the list at once with no thread open, and stays put while one is; the rest keep their places', () => {
    const shown = listGroups(model([unread('a'), unread('b'), unread('c')]));
    const latest = listGroups(model([unread('a', { last_agent_at: at(9) }), unread('b', { last_agent_at: at(-5), done: merged(1) }), unread('c')]));
    const how = { adopt: false, keep: null, gone: new Set<string>() };
    const next = shownAfter(shown, latest, { ...how, open: null });
    expect(ids(next, 'working')).toEqual(['a', 'c']);
    expect(ids(next, 'done')).toEqual(['b']);
    expect(ids(shownAfter(shown, latest, { ...how, open: { id: 'b' } as never }), 'working')).toEqual(['a', 'b', 'c']);
  });
});

