/**
 * Every group in the list closes and opens by a click on its header
 * (approval "inbox-list-groups-close"). What is proved, on the window's own
 * InboxList: each group's header is a button with aria-expanded that hides and
 * shows its rows; its only chevron is a decorative one that shows at once
 * while the pointer is on the header, or on keyboard focus, never on a touch
 * (owner, 2026-11-08: no wait, as the sidebar's sections); for someone
 * who never closed one, Quiet and Snoozed start closed and every other group
 * open; the choice is this browser's (storage) and survives a remount, while
 * the tour's list ignores it; something new inside a closed group bolds its
 * count without opening it, and opening then closing again clears that;
 * closed Needs you (Stopped, Holding up work and Waiting on you drawn as one) keeps the warning triangle; focus in a row
 * of the group that closes goes to its header; with cookies that are not kept,
 * a header still toggles its group. A closed header looks exactly as an open
 * one (owner's correction): same fill, words and weight, no outline; only a
 * count with something new goes bold. The list's keys: ↓ ↑ stop on the headers,
 * while Home End and J K (no thread open) go to threads only.
 *
 * DOM-gated: runs under DOM_TESTS=1 (happy-dom), from tests/dom-test-list.txt.
 */
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { act } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import type { InboxListGroupId, InboxListRow, InboxListSection, InboxSectionId } from '@plannotator/core/inbox-types';
import { expectFocusOn } from '../../tests/helpers/focus';

const hasDom = typeof document !== 'undefined';
const { InboxList } = (hasDom ? await import('./components/InboxList') : {}) as typeof import('./components/InboxList');
const { SidebarProvider } = (hasDom ? await import('./shell/sidebar') : {}) as typeof import('./shell/sidebar');
const { LIST_GROUPS_COOKIE } = await import('./listGroups');
const { listKeyTarget } = await import('./listKeys');
const { loadCascade } = await import('./cssCascade.testing');
const CSS = readFileSync(join(import.meta.dir, 'inbox.css'), 'utf8');
const { setStorageBackend, resetStorageBackend } = await import('@plannotator/ui/utils/storage');

let root: Root | null = null;
let host: HTMLElement | null = null;
// The choice persists through Plannotator's storage (cookies in the app); a map stands in for them here.
const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  setStorageBackend({
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => void stored.set(key, value),
    removeItem: (key) => void stored.delete(key),
  });
});
afterEach(() => {
  if (!hasDom) return;
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = '';
  resetStorageBackend();
});

const LONG_AGO = '2026-10-10T10:00:00.000Z';
function row(id: string, section: InboxSectionId, extra: Partial<InboxListRow> = {}): InboxListRow {
  return {
    thread_id: id,
    project_id: 'prj_1',
    subject: `Thread ${id}`,
    author: { kind: 'agent', host: 'claude-code', session: `ses_${id}`, name: null },
    created_at: LONG_AGO,
    last_at: LONG_AGO,
    last_agent_at: LONG_AGO,
    last_author: 'agent',
    message_count: 1,
    resolved_at: null,
    questions: { open: section === 'quiet' ? 0 : 1, picked: 0, stopped: section === 'stopped', holds_up: section === 'holding' ? ['x'] : [], prompt: null, actions: 0 },
    waiting_on_person: section !== 'quiet',
    project: { id: 'prj_1', name: 'alpha' },
    thread_name: null,
    section,
    unread: section !== 'quiet',
    answered_not_sent: false,
    waiting_since: null,
    unseen: 0,
    sent: null,
    guide: false,
    ...extra,
  } as InboxListRow;
}

// This Inbox's own groups: Needs you stands for the Stopped, Holding and Waiting sections (held.ts `listGroups`); Tagged you
// comes only from a Spaces server (listTaggedSection.test.tsx); Landed only in a curated super thread; Done is a folded band.
const LABELS: Record<Exclude<InboxListGroupId, 'priority' | 'archived' | 'tagged' | 'shipping' | 'done' | 'landed' | 'stopped' | 'holding' | 'waiting'>, string> = {
  needs: 'Needs you',
  new: 'New since you looked',
  sent: 'Sent',
  quiet: 'Quiet',
  snoozed: 'Snoozed',
};
const GROUPS = Object.keys(LABELS) as (keyof typeof LABELS)[];
const section = (id: keyof typeof LABELS, threads: InboxListRow[]): InboxListSection => ({ id, label: LABELS[id], threads });
/**
 * One row in every group (Needs you: one each of Stopped, Holding and Waiting, as listGroups draws them; the Snoozed
 * band's a snoozed Stopped row), plus `more` rows by group.
 */
function sections(more: Partial<Record<InboxListGroupId, InboxListRow[]>> = {}): InboxListSection[] {
  return GROUPS.map((id) =>
    section(id, id === 'needs' ? [row('t_stopped', 'stopped'), row('t_holding', 'holding'), row('t_waiting', 'waiting'), ...(more.needs ?? [])] : [row(`t_${id}`, id === 'snoozed' ? 'stopped' : (id as InboxSectionId)), ...(more[id] ?? [])]),
  );
}

function draw(list: InboxListSection[], opts: { remember?: boolean } = {}): void {
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => {
    root!.render(
      <SidebarProvider>
        <div className="pn-inbox">
          <InboxList
            title="Inbox"
            path={null}
            sections={list}
            filtered={false}
            narrow={false}
            selectedThreadId={null}
            notice={null}
            onShowNew={() => {}}
            onOpen={() => {}}
            rememberLook={opts.remember}
          />
        </div>
      </SidebarProvider>,
    );
  });
}
function remount(list: InboxListSection[], opts: { remember?: boolean } = {}): void {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
  draw(list, opts);
}

const group = (id: InboxListGroupId) => host!.querySelector<HTMLElement>(`[data-section-id="${id}"]`)!;
const header = (id: InboxListGroupId) => group(id).querySelector<HTMLButtonElement>('button.ib-band')!;
const isOpen = (id: InboxListGroupId) => header(id).getAttribute('aria-expanded') === 'true';
const rowsIn = (id: InboxListGroupId) => group(id).querySelectorAll('[data-thread-id]').length;
const count = (id: InboxListGroupId) => header(id).querySelector<HTMLElement>('.ib-n')!;
const click = (el: HTMLElement) => act(() => el.click());
/** The header's icons but the closed group's warning triangle and its decorative chevron. */
const otherIcons = (id: InboxListGroupId) => [...header(id).querySelectorAll('svg')].filter((svg) => !svg.closest('.ib-zband-tri') && !svg.classList.contains('ib-band-chev'));

test.skipIf(!hasDom)('every header is a button that closes and opens its group; defaults as before', () => {
  if (!hasDom) return;
  draw(sections());
  for (const id of GROUPS) {
    const band = header(id);
    expect(band.tagName).toBe('BUTTON');
    expect(band.getAttribute('type')).toBe('button');
    // One chevron, hidden from a screen reader (aria-expanded says open or closed); the only other icon a header
    // may hold is the closed group's warning triangle.
    expect(otherIcons(id)).toHaveLength(0);
    const chevs = band.querySelectorAll('svg.ib-band-chev');
    expect(chevs).toHaveLength(1);
    expect(chevs[0]!.getAttribute('aria-hidden')).toBe('true');
  }
  // Someone who never closed a group: Quiet and the Snoozed band closed, everything else open.
  expect(GROUPS.filter(isOpen)).toEqual(['needs', 'new', 'sent']);
  for (const id of GROUPS) {
    const was = isOpen(id);
    const rows = id === 'needs' ? 3 : 1;
    expect(rowsIn(id)).toBe(was ? rows : 0);
    click(header(id));
    expect(isOpen(id)).toBe(!was);
    expect(rowsIn(id)).toBe(was ? 0 : rows);
    expect(otherIcons(id)).toHaveLength(0);
    click(header(id));
    expect(isOpen(id)).toBe(was);
    expect(rowsIn(id)).toBe(was ? rows : 0);
  }
});

/** The header's chevron is showing (inbox.css fades it in on `data-chev`). */
const chevShown = (id: InboxListGroupId) => header(id).hasAttribute('data-chev');
// React's onPointerEnter and onPointerLeave listen for pointerover and pointerout, with where the pointer came from or went.
const pointer = (el: HTMLElement, type: 'pointerover' | 'pointerout', pointerType = 'mouse') =>
  act(() => {
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, relatedTarget: document.body }));
  });
const wait = (ms: number) => act(() => jest.advanceTimersByTime(ms));

test.skipIf(!hasDom)('a header shows its chevron at once while the pointer is on it, at once on keyboard focus, never on a touch', () => {
  if (!hasDom) return;
  jest.useFakeTimers();
  try {
    draw(sections());
    const cascade = loadCascade(CSS);
    const chev = (id: InboxListGroupId) => header(id).querySelector('svg.ib-band-chev')!;
    // The pointer on the header: shown with no wait, and drawn (opacity 1), open or closed; gone on leave.
    pointer(header('needs'), 'pointerover');
    expect(chevShown('needs')).toBe(true);
    expect(cascade.resolved(chev('needs'), 'opacity')).toBe('1');
    expect(chevShown('sent')).toBe(false);
    click(header('needs'));
    expect(isOpen('needs')).toBe(false);
    expect(chevShown('needs')).toBe(true);
    pointer(header('needs'), 'pointerout');
    expect(chevShown('needs')).toBe(false);
    pointer(header('quiet'), 'pointerover');
    expect(isOpen('quiet')).toBe(false);
    expect(chevShown('quiet')).toBe(true);
    pointer(header('quiet'), 'pointerout');
    // A touch shows nothing, however long.
    pointer(header('new'), 'pointerover', 'touch');
    wait(2000);
    expect(chevShown('new')).toBe(false);
    // Keyboard focus: at once; gone when focus leaves.
    act(() => header('sent').focus());
    expect(chevShown('sent')).toBe(true);
    act(() => header('sent').blur());
    expect(chevShown('sent')).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

test.skipIf(!hasDom)('the chevron is hidden until shown, and points right on a closed group and down on an open one', () => {
  if (!hasDom) return;
  draw(sections());
  const cascade = loadCascade(CSS);
  const chev = (id: InboxListGroupId) => header(id).querySelector('svg.ib-band-chev')!;
  expect(cascade.resolved(chev('needs'), 'opacity')).toBe('0');
  expect(cascade.resolved(chev('needs'), 'rotate')).toBe('90deg');
  expect(cascade.resolved(chev('quiet'), 'rotate') ?? 'none').not.toBe('90deg');
});

test.skipIf(!hasDom)('the closed groups are this browser’s, kept across a remount; the tour ignores them', () => {
  if (!hasDom) return;
  draw(sections());
  click(header('needs'));
  click(header('new'));
  click(header('quiet'));
  expect(stored.get(LIST_GROUPS_COOKIE)).toMatch(/needs:\d+/);
  remount(sections());
  expect(isOpen('needs')).toBe(false);
  expect(isOpen('new')).toBe(false);
  expect(isOpen('quiet')).toBe(true);
  expect(isOpen('sent')).toBe(true);
  expect(rowsIn('needs')).toBe(0);
  expect(rowsIn('quiet')).toBe(1);
  // Opened again: the group is back to its default and leaves the cookie.
  click(header('needs'));
  click(header('new'));
  expect(stored.get(LIST_GROUPS_COOKIE)).toBe('quiet:open');
  // The tour draws every group at its default whatever this browser chose, and does not keep its toggles.
  click(header('sent'));
  const before = stored.get(LIST_GROUPS_COOKIE);
  remount(sections(), { remember: false });
  expect(GROUPS.filter(isOpen)).toEqual(['needs', 'new', 'sent']);
  click(header('needs'));
  expect(isOpen('needs')).toBe(false);
  expect(stored.get(LIST_GROUPS_COOKIE)).toBe(before);
});

test.skipIf(!hasDom)('a cookie entry for Stopped on you, Holding up work or Waiting on you from before they were one group is ignored: Needs you starts open', () => {
  if (!hasDom) return;
  stored.set(LIST_GROUPS_COOKIE, 'stopped:1762400000000,holding:1762400000000,waiting:1762400000000');
  draw(sections());
  expect(isOpen('needs')).toBe(true);
  expect(rowsIn('needs')).toBe(3);
});

test.skipIf(!hasDom)('something new inside a closed group bolds its count and never opens it', () => {
  if (!hasDom) return;
  draw(sections());
  click(header('new'));
  click(header('needs'));
  expect(count('new').hasAttribute('data-new')).toBe(false);
  const now = new Date(Date.now() + 1000).toISOString();
  // New: an agent's message after the close. Needs you: only an old row the person marked unread (no new message).
  draw(
    sections({
      new: [row('t_news', 'new', { last_at: now, last_agent_at: now })],
      needs: [row('t_old', 'waiting', { last_at: now })],
    }),
  );
  expect(isOpen('new')).toBe(false);
  expect(rowsIn('new')).toBe(0);
  expect(count('new').hasAttribute('data-new')).toBe(true);
  expect(count('new').textContent).toContain('2');
  expect(count('needs').hasAttribute('data-new')).toBe(false);
  // Read rows (not unread) arriving in a closed group are not news either.
  draw(sections({ quiet: [row('t_read', 'quiet', { last_at: now, last_agent_at: now })] }));
  expect(count('quiet').hasAttribute('data-new')).toBe(false);
  // Opened and closed again: counted from the new close, the bold goes.
  draw(sections({ new: [row('t_news', 'new', { last_at: now, last_agent_at: now })] }));
  expect(count('new').hasAttribute('data-new')).toBe(true);
  click(header('new'));
  expect(count('new').hasAttribute('data-new')).toBe(false);
  expect(rowsIn('new')).toBe(2);
});

test.skipIf(!hasDom)('closed Needs you keeps the warning triangle while a Stopped or Holding row is in it; other closed groups have none', () => {
  if (!hasDom) return;
  draw(sections());
  const tri = (id: InboxListGroupId) => header(id).querySelector('[data-folded-blocker]');
  const withRows = (...rows: InboxListRow[]) => sections().map((s) => (s.id === 'needs' ? { ...s, threads: rows } : s));
  expect(tri('needs')).toBeNull();
  click(header('needs'));
  expect(tri('needs')?.hasAttribute('data-stopped')).toBe(true);
  // Only a Holding row and a Waiting row: the triangle without the stopped mark; only Waiting rows: none.
  draw(withRows(row('t_holding', 'holding'), row('t_waiting', 'waiting')));
  expect(tri('needs')).not.toBeNull();
  expect(tri('needs')?.hasAttribute('data-stopped')).toBe(false);
  draw(withRows(row('t_waiting', 'waiting')));
  expect(tri('needs')).toBeNull();
  expect(tri('quiet')).toBeNull();
  // The Snoozed band keeps today's: a snoozed Stopped row draws the stopped triangle while it is folded.
  expect(header('snoozed').querySelector('[data-snooze-blocker][data-stopped]')).not.toBeNull();
});

test.skipIf(!hasDom)('focus in a row of the group that closes moves to its header', () => {
  if (!hasDom) return;
  draw(sections());
  const focusable = group('needs').querySelector<HTMLElement>('[data-thread-id]')!;
  act(() => focusable.focus());
  // A click that does not move focus itself (Safari does not focus a clicked button).
  click(header('needs'));
  expect(isOpen('needs')).toBe(false);
  expectFocusOn(header('needs'), 'the Needs you header');
  // Focus elsewhere stays where it is.
  const other = group('sent').querySelector<HTMLElement>('[data-thread-id]')!;
  act(() => other.focus());
  click(header('new'));
  expectFocusOn(other, 'the Sent row');
});

test.skipIf(!hasDom)('with storage that keeps nothing (cookies blocked), a header still closes and opens its group', () => {
  if (!hasDom) return;
  setStorageBackend({ getItem: () => null, setItem: () => {}, removeItem: () => {} });
  draw(sections());
  click(header('needs'));
  expect(isOpen('needs')).toBe(false);
  expect(rowsIn('needs')).toBe(0);
  click(header('needs'));
  expect(isOpen('needs')).toBe(true);
});

/** What a list key reaches from `from`, in words. */
function described(el: Element | null): string {
  if (!el) return 'nothing';
  const row = el.getAttribute('data-thread-id');
  if (row) return `row ${row}`;
  return `header ${el.closest('[data-section-id]')?.getAttribute('data-section-id')}`;
}
const rowEl = (id: string) => host!.querySelector<HTMLElement>(`.ib-lbody [data-thread-id="${id}"]`)!;
const press = (key: string) =>
  act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
// happy-dom has no layout: every element counts as drawn (`listStops` keeps what has a box).
const drawnRects = () => {
  const real = Element.prototype.getClientRects;
  Element.prototype.getClientRects = function () {
    return [{ width: 1, height: 1 }] as unknown as DOMRectList;
  };
  return () => void (Element.prototype.getClientRects = real);
};

test.skipIf(!hasDom)('↓ ↑ stop on the headers; Home and End go to the first and last thread, past the closed groups’ headers', () => {
  if (!hasDom) return;
  const restore = drawnRects();
  try {
    draw(sections());
    act(() => rowEl('t_waiting').focus());
    press('End');
    // Quiet and the Snoozed band are closed below Sent: their headers are not threads.
    expectFocusOn(rowEl('t_sent'));
    press('Home');
    expectFocusOn(rowEl('t_stopped'));
    press('ArrowDown');
    expectFocusOn(rowEl('t_holding'));
    press('ArrowUp');
    expectFocusOn(rowEl('t_stopped'));
    press('ArrowUp');
    expectFocusOn(header('needs'), 'the Needs you header');
  } finally {
    restore();
  }
});

test.skipIf(!hasDom)('J K with no thread open go along the threads only: over a header, and from a header to its first thread', () => {
  if (!hasDom) return;
  const restore = drawnRects();
  try {
    draw(sections());
    const body = host!.querySelector<HTMLElement>('.ib-lbody')!;
    expect(described(listKeyTarget(body, rowEl('t_stopped'), 'j'))).toBe('row t_holding');
    expect(described(listKeyTarget(body, rowEl('t_holding'), 'k'))).toBe('row t_stopped');
    expect(described(listKeyTarget(body, header('needs'), 'j'))).toBe('row t_stopped');
    expect(described(listKeyTarget(body, header('new'), 'k'))).toBe('row t_waiting');
    // No wrap, and nothing past the last thread (closed Quiet and Snoozed below it).
    expect(described(listKeyTarget(body, rowEl('t_stopped'), 'k'))).toBe('nothing');
    expect(described(listKeyTarget(body, rowEl('t_sent'), 'j'))).toBe('nothing');
    // ↓ from the last thread still reaches the closed Quiet's header.
    expect(described(listKeyTarget(body, rowEl('t_sent'), 'down'))).toBe('header quiet');
  } finally {
    restore();
  }
});

test.skipIf(!hasDom)('a closed header looks as an open one: same fill, words, weight and no outline; only a new count is bold', () => {
  if (!hasDom) return;
  draw(sections());
  click(header('needs'));
  click(header('new'));
  const now = new Date(Date.now() + 1000).toISOString();
  draw(sections({ new: [row('t_news', 'new', { last_at: now, last_agent_at: now })] }));
  expect(isOpen('sent')).toBe(true);
  const cascade = loadCascade(CSS);
  const look = (el: Element) =>
    ['background', 'background-color', 'color', 'font-weight', 'box-shadow', 'border', 'outline', 'opacity'].map((prop) => `${prop}: ${cascade.resolved(el, prop) ?? '-'}`);
  // Closed by the person (Needs you), closed by default (Quiet), and with something new inside (New), against open Sent.
  for (const id of ['needs', 'quiet', 'new'] as const) {
    expect(isOpen(id)).toBe(false);
    expect(look(header(id))).toEqual(look(header('sent')));
  }
  expect(look(count('needs'))).toEqual(look(count('sent')));
  expect(cascade.resolved(count('new'), 'font-weight')).toBe('700');
  expect(cascade.resolved(count('sent'), 'font-weight')).not.toBe('700');
});
