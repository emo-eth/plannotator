/**
 * The window draws Stopped on you, Holding up work and Waiting on you as one Needs you group (GRO-509): where Stopped
 * was, rows stopped, then holding, then waiting, each newest first. Every row keeps its own `section` (so its badge:
 * Stopped, Holds up N), the server's sections are untouched, and the held rules treat the group like any other.
 */
import { describe, expect, test } from 'bun:test';
import type { InboxListRow, InboxListSection } from '@plannotator/core/inbox-types';
import { drawnSection, listGroups, settleOwn, settlesOnBack, waitingCount } from './held';
import { pinnedState, unpinnedWhere } from './pins';

const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00Z`;
const r = (id: string, section: InboxListRow['section'], minute: number, extra: Partial<InboxListRow> = {}) =>
  ({
    thread_id: id,
    project: { id: 'prj_a', name: 'docs-site' },
    last_at: at(minute),
    last_agent_at: at(minute),
    last_author: 'agent',
    section,
    unseen: 0,
    unread: false,
    resolved_at: null,
    sent: null,
    questions: { open: 1, picked: 0, stopped: false, holds_up: section === 'holding' ? ['x', 'y'] : [] },
    ...extra,
  }) as unknown as InboxListRow;
const server = (...rows: InboxListRow[]): InboxListSection[] =>
  (['stopped', 'holding', 'waiting', 'new', 'sent', 'quiet'] as const).map((id) => ({ id, label: id, threads: rows.filter((row) => row.section === id).sort((a, b) => b.last_at.localeCompare(a.last_at)) }));
const ids = (list: readonly InboxListSection[]) => list.filter((s) => s.threads.length).map((s) => `${s.id}:${s.threads.map((t) => t.thread_id).join(',')}`);

describe('Needs you', () => {
  test('one group where Stopped was: stopped, then holding, then waiting, each newest first; rows keep their section and badge', () => {
    const rows = [r('w-old', 'waiting', 1), r('w-new', 'waiting', 9), r('h', 'holding', 2), r('s-old', 'stopped', 3), r('s-new', 'stopped', 4), r('n', 'new', 5)];
    const model = server(...rows);
    const list = listGroups({ sections: model });
    expect(list.map((s) => s.id)).toEqual(['priority', 'needs', 'new', 'sent', 'quiet', 'snoozed', 'done']);
    expect(list[1]!.label).toBe('Needs you');
    expect(ids(list)).toEqual(['needs:s-new,s-old,h,w-new,w-old', 'new:n']);
    const drawn = list[1]!.threads;
    expect(drawn.map((row) => row.section)).toEqual(['stopped', 'stopped', 'holding', 'waiting', 'waiting']);
    expect(pinnedState(drawn[2]!)).toMatchObject({ kind: 'hold', words: 'Holds up 2' });
    expect(pinnedState(drawn[0]!)).toMatchObject({ kind: 'stop', words: 'Stopped' });
    // The server's sections are not touched.
    expect(ids(model)).toEqual(['stopped:s-new,s-old', 'holding:h', 'waiting:w-new,w-old', 'new:n']);
    expect(unpinnedWhere(drawn[3]!)).toBe('Still in Needs you');
  });

  test('a Priority row leaves Needs you; the sidebar count and drawnSection read the merged group', () => {
    const model = server(r('p', 'stopped', 1, { priority: { person: true, at: at(1), ask: null } }), r('w', 'waiting', 2));
    const list = listGroups({ sections: model });
    expect(ids(list)).toEqual(['priority:p', 'needs:w']);
    expect(drawnSection(list, 'w')).toBe('needs');
    // The sidebar counts the server's sections (a Priority row is counted where the server puts it); the drawn group counts alike.
    expect(waitingCount(model)).toBe(2);
    expect(waitingCount(list.filter((s) => s.id !== 'priority'))).toBe(1);
  });

  test('a held row stays in Needs you at a settle, and one that starts waiting while drawn elsewhere moves on Back', () => {
    const shown = listGroups({ sections: server(r('a', 'waiting', 5), r('b', 'new', 4)) });
    // An agent wrote in a: it is a Stopped row now, with news. It holds in Needs you, ahead of Show.
    const latest = listGroups({ sections: server(r('a', 'stopped', 8, { unseen: 1 }), r('b', 'new', 4)) });
    expect(ids(settleOwn(shown, latest))).toEqual(['needs:a', 'new:b']);
    // Back: still waiting on the person, drawn in the group its state gives it: stays; drawn in Quiet: moves.
    expect(settlesOnBack(shown, r('a', 'holding', 5))).toBe(false);
    expect(settlesOnBack(listGroups({ sections: server(r('a', 'quiet', 5)) }), r('a', 'holding', 5))).toBe(true);
  });
});
