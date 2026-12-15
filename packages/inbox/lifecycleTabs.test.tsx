/**
 * The list's state tabs (GRO-509) on the window's own InboxList, narrowed the way App narrows it (lifecycleView.ts), with
 * the Inbox's archived route stood in.
 *
 * What this catches: the default tab drawing a row nothing waits on the person for; a tab drawing a row of another
 * state, or All dropping one; a count that disagrees with the rows; Finished or Rejected not asking the archived route
 * for its own state, or drawing the live groups; the choice lost on a remount; the arrow keys not choosing a tab;
 * Needs you ordering anything but stopped, holding, waiting, or a row losing its own badge (Stopped, Holds up N);
 * no empty words for an empty tab.
 *
 * DOM-gated: runs under DOM_TESTS=1 (happy-dom), from tests/dom-test-list.txt.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import type { InboxListRow, InboxListSection, InboxSectionId } from '@plannotator/core/inbox-types';
import type { ArchivedModel } from './api';
import type { TidyController } from './components/Tidy';
import { hover } from './testing/tooltip';
import { expectFocusOn } from '../../tests/helpers/focus';

const hasDom = typeof document !== 'undefined';
const { InboxList } = (hasDom ? await import('./components/InboxList') : {}) as typeof import('./components/InboxList');
const { SidebarProvider } = (hasDom ? await import('./shell/sidebar') : {}) as typeof import('./shell/sidebar');
const { useArchivedGroup } = await import('./data/actions/archivedGroup');
const { createInboxQueryClient } = await import('./data/client');
const { inboxApi } = await import('./api');
const { listGroups } = await import('./held');
const { LIST_GROUPS_COOKIE } = await import('./listGroups');
const { filterLifecycleSections, lifecycleCounts, LIFECYCLE_TAB_COOKIE, resetLifecycleTabForTests, useLifecycleTab } = await import('./lifecycleView');
const { setStorageBackend, resetStorageBackend } = await import('@plannotator/ui/utils/storage');

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const TIDY: TidyController = { surface: 'list', scope: null, plan: null, run: null, start: async () => null, refresh: () => {} };

function row(id: string, section: InboxSectionId, hours: number, extra: Partial<InboxListRow> = {}): InboxListRow {
  const asks = section === 'stopped' || section === 'holding' || section === 'waiting';
  return {
    thread_id: id,
    project_id: 'prj_a',
    project: { id: 'prj_a', name: 'billing-svc' },
    subject: `Thread ${id}`,
    thread_name: null,
    author: { kind: 'agent', host: 'claude-code', session: 'ses_1', name: null },
    created_at: ago(500),
    last_at: ago(hours),
    last_agent_at: ago(hours),
    last_author: 'agent',
    message_count: 1,
    resolved_at: null,
    questions: { open: asks ? 1 : 0, picked: 0, stopped: section === 'stopped', holds_up: section === 'holding' ? ['a', 'b'] : [], prompt: null, actions: 0 },
    waiting_on_person: asks,
    section,
    unread: false,
    answered_not_sent: false,
    waiting_since: null,
    unseen: 0,
    sent: null,
    guide: false,
    ...extra,
  } as InboxListRow;
}

// The server's sections, as it sends them (stopped, holding, waiting apart, each newest first); listGroups draws them as Needs you.
const SERVER: InboxListSection[] = [
  { id: 'stopped', label: 'Stopped on you', threads: [row('s_new', 'stopped', 2), row('s_old', 'stopped', 6)] },
  { id: 'holding', label: 'Holding up work', threads: [row('h_1', 'holding', 1)] },
  { id: 'waiting', label: 'Waiting on you', threads: [row('w_new', 'waiting', 3), row('w_old', 'waiting', 20)] },
  { id: 'new', label: 'New since you looked', threads: [row('n_fresh', 'new', 5)] },
  { id: 'quiet', label: 'Quiet', threads: [row('q_working', 'quiet', 10), row('q_stalled', 'quiet', 100), row('q_marked', 'quiet', 100, { lifecycle: { state: 'working', mark: { state: 'working', at: ago(1), by: 'person' }, moved_at: ago(1) } as InboxListRow['lifecycle'] })] },
];
const LIVE = (): InboxListSection[] => listGroups({ sections: SERVER });
const ALL_LIVE = ['s_new', 's_old', 'h_1', 'w_new', 'w_old', 'n_fresh', 'q_working', 'q_stalled', 'q_marked'];

let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient;
let asks: { lifecycle?: string }[] = [];
let archived: Record<'finished' | 'rejected', InboxListRow[]> = { finished: [], rejected: [] };
const spies: { mockRestore: () => void }[] = [];
const stored = new Map<string, string>();

beforeEach(() => {
  stored.clear();
  setStorageBackend({ getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => void stored.set(key, value), removeItem: (key) => void stored.delete(key) });
  resetLifecycleTabForTests();
  // Quiet starts closed (listGroups.ts): open, so the rows in it are drawn.
  stored.set(LIST_GROUPS_COOKIE, 'quiet:open');
  client = createInboxQueryClient();
  asks = [];
  archived = {
    finished: [row('f_1', 'quiet', 200, { resolved_at: ago(30) }), row('f_2', 'quiet', 300, { resolved_at: ago(40) })],
    rejected: [row('r_1', 'quiet', 200, { resolved_at: ago(50), lifecycle: { state: 'rejected', mark: { state: 'rejected', at: ago(50), by: 'person' }, moved_at: ago(50) } as InboxListRow['lifecycle'] })],
  };
  spies.push(
    spyOn(inboxApi, 'archived').mockImplementation(async (input = {}) => {
      asks.push({ lifecycle: input.lifecycle });
      const rows = input.lifecycle ? archived[input.lifecycle] : [...archived.finished, ...archived.rejected];
      return { serverSession: 's', cursor: 1, project: null, projects: [], total: rows.length, offset: 0, limit: input.limit ?? 50, threads: rows.slice(0, input.limit ?? 50) } as ArchivedModel;
    }),
  );
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  resetLifecycleTabForTests();
  resetStorageBackend();
  if (!hasDom) return;
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = '';
});

/** What App does with the list (app/useListView.ts): the tab narrows the sections, and the counts read the rest. */
function Harness({ live }: { live: InboxListSection[] }) {
  const [tab] = useLifecycleTab();
  const { host: archivedHost } = useArchivedGroup({
    project: null,
    merged: false,
    filter: (rows) => rows,
    showToast: () => {},
    showError: () => {},
    afterWrite: async () => {},
    archive: async () => {},
    go: () => {},
    refreshList: async () => {},
  });
  const now = Date.now();
  return (
    <InboxList
      title="Inbox"
      path={null}
      sections={filterLifecycleSections(live, tab, now)}
      lifecycleCounts={lifecycleCounts(live, now)}
      sort={{ epoch: 1, keep: null }}
      filtered={false}
      narrow={false}
      phone={false}
      selectedThreadId={null}
      notice={null}
      onShowNew={() => {}}
      onOpen={() => {}}
      onRowAction={(r, action) => (action === 'unarchive' ? archivedHost.unarchive(r) : undefined)}
      tidy={TIDY}
      archived={archivedHost}
    />
  );
}

function render(live: InboxListSection[] = LIVE()): void {
  if (!host) {
    host = document.createElement('div');
    host.className = 'pn-inbox';
    document.body.append(host);
    root = createRoot(host);
  }
  act(() => {
    root!.render(
      <QueryClientProvider client={client}>
        <SidebarProvider>
          <Harness live={live} />
        </SidebarProvider>
      </QueryClientProvider>,
    );
  });
}

/** A reload of the list: the page's copy of the choice is kept by the cookie alone. */
function remount(): void {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
  render();
}

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
const tabEl = (id: string) => document.querySelector<HTMLButtonElement>(`[data-lifecycle-tab="${id}"]`)!;
const selected = () => [...document.querySelectorAll('[data-lifecycle-tab]')].filter((el) => el.getAttribute('aria-selected') === 'true').map((el) => el.getAttribute('data-lifecycle-tab'));
const countOf = (id: string) => tabEl(id).querySelector('.ib-n')?.textContent?.trim() ?? null;
const drawn = () => [...document.querySelectorAll('.ib-lbody [data-thread-id]')].map((el) => el.getAttribute('data-thread-id')!);
const groups = () => [...document.querySelectorAll('.ib-lbody .ib-group[data-section-id]')].map((el) => el.getAttribute('data-section-id'));
async function pick(id: string): Promise<void> {
  act(() => tabEl(id).click());
  await settle();
  await settle();
}

test.skipIf(!hasDom)('the strip is a tablist of the six tabs, Needs you chosen and the others not, each with its count', () => {
  render();
  const strip = document.querySelector('[data-lifecycle-tabs]')!;
  expect(strip.getAttribute('role')).toBe('tablist');
  expect(strip.getAttribute('aria-label')).toBe('Thread state');
  const tabs = [...strip.querySelectorAll('[role="tab"]')];
  expect(tabs.map((el) => el.getAttribute('data-lifecycle-tab'))).toEqual(['action', 'working', 'stalled', 'finished', 'rejected', 'all']);
  expect(tabs.map((el) => el.firstChild?.textContent)).toEqual(['Needs you', 'Working', 'Stalled', 'Finished', 'Rejected', 'All']);
  expect(selected()).toEqual(['action']);
  expect([countOf('action'), countOf('working'), countOf('stalled'), countOf('all')]).toEqual(['5', '3', '1', '9']);
  // Finished and Rejected are not on the live list: no count until one is open.
  expect([countOf('finished'), countOf('rejected')]).toEqual([null, null]);
});

test.skipIf(!hasDom)('the default tab draws only the rows with something waiting on the person, in one Needs you group', () => {
  render();
  expect(groups()).toEqual(['needs']);
  expect(drawn().sort()).toEqual(['h_1', 's_new', 's_old', 'w_new', 'w_old']);
  expect(document.querySelector('[data-section-id="needs"]')!.getAttribute('aria-label')).toBe('Needs you');
  expect(document.querySelector('[data-lifecycle-empty]')).toBeNull();
  expect(asks).toEqual([]);
});

test.skipIf(!hasDom)('Needs you orders stopped, then holding, then waiting, each newest first, and every row keeps its own badge', () => {
  render();
  const rows = [...document.querySelectorAll<HTMLElement>('[data-section-id="needs"] [data-thread-id]')];
  expect(rows.map((el) => el.getAttribute('data-thread-id'))).toEqual(['s_new', 's_old', 'h_1', 'w_new', 'w_old']);
  expect(rows.map((el) => el.getAttribute('data-section'))).toEqual(['stopped', 'stopped', 'holding', 'waiting', 'waiting']);
  const text = (id: string) => rows.find((el) => el.getAttribute('data-thread-id') === id)!.textContent ?? '';
  expect(text('s_new')).toContain('Stopped');
  expect(text('h_1')).toContain('Holds up 2');
  expect(text('w_new')).not.toContain('Stopped');
});

test.skipIf(!hasDom)('Working, Stalled and All each draw exactly their rows, a mark standing included', async () => {
  render();
  await pick('working');
  expect(selected()).toEqual(['working']);
  expect(drawn().sort()).toEqual(['n_fresh', 'q_marked', 'q_working']);
  expect(document.querySelector('[data-section-id="needs"]')).toBeNull();
  await pick('stalled');
  expect(drawn()).toEqual(['q_stalled']);
  await pick('all');
  expect(drawn().sort()).toEqual([...ALL_LIVE].sort());
  expect(groups()).toEqual(['needs', 'new', 'quiet']);
  expect(asks).toEqual([]);
});

test.skipIf(!hasDom)('a tab with no row says so in its own words, and no other tab does', async () => {
  render(listGroups({ sections: [{ id: 'quiet', label: 'Quiet', threads: [row('only', 'quiet', 1)] }] }));
  expect(document.querySelector('[data-lifecycle-empty]')?.textContent).toBe('Nothing needs you.');
  await pick('stalled');
  expect(document.querySelector('[data-lifecycle-empty]')?.textContent).toBe('Nothing stalled.');
  await pick('working');
  expect(document.querySelector('[data-lifecycle-empty]')).toBeNull();
  expect(drawn()).toEqual(['only']);
});

test.skipIf(!hasDom)('Finished and Rejected read the archived route for their own state and draw its rows open; the live groups step aside', async () => {
  render();
  await pick('finished');
  expect(asks.length).toBeGreaterThan(0);
  expect(new Set(asks.map((ask) => ask.lifecycle))).toEqual(new Set(['finished']));
  const group = document.querySelector('.ib-lbody .ib-group[data-section-id="archived"][data-lifecycle-archived="finished"]')!;
  expect(group).not.toBeNull();
  expect([...group.querySelectorAll('[data-thread-id]')].map((el) => el.getAttribute('data-thread-id'))).toEqual(['f_1', 'f_2']);
  expect(drawn()).toEqual(['f_1', 'f_2']);
  expect(groups()).toEqual(['archived']);
  expect(countOf('finished')).toBe('2');

  asks = [];
  await pick('rejected');
  expect(new Set(asks.map((ask) => ask.lifecycle))).toEqual(new Set(['rejected']));
  expect(drawn()).toEqual(['r_1']);
  expect(document.querySelector('[data-lifecycle-archived="finished"]')).toBeNull();
  expect(countOf('rejected')).toBe('1');
  // Unarchive stays on these rows, as in the Archived group.
  hover(document.querySelector('[data-row="r_1"]')!.querySelector('[data-thread-id]') ?? document.querySelector('[data-row="r_1"]')!.firstElementChild!);
  expect(document.querySelector('[data-row="r_1"] [data-row-unarchive]')).not.toBeNull();
});

test.skipIf(!hasDom)('an empty Finished tab says "Nothing finished." once the route has answered', async () => {
  archived.finished = [];
  render();
  await pick('finished');
  expect(document.querySelector('[data-lifecycle-empty]')?.textContent).toBe('Nothing finished.');
});

test.skipIf(!hasDom)('the choice is kept in the cookie and survives a remount; a stray value is Needs you', async () => {
  render();
  await pick('stalled');
  expect(stored.get(LIFECYCLE_TAB_COOKIE)).toBe('stalled');
  remount();
  expect(selected()).toEqual(['stalled']);
  expect(drawn()).toEqual(['q_stalled']);
  // Back to the default: no entry kept.
  await pick('action');
  expect(stored.has(LIFECYCLE_TAB_COOKIE)).toBe(false);
  stored.set(LIFECYCLE_TAB_COOKIE, 'everything');
  remount();
  expect(selected()).toEqual(['action']);
});

test.skipIf(!hasDom)('the chosen tab is scrolled into view on load and on a change, so a kept Rejected or All is not hidden past the strip edge (GRO-509)', async () => {
  const scrolled: (string | null)[] = [];
  const saved = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.getAttribute('data-lifecycle-tab'));
  };
  try {
    stored.set(LIFECYCLE_TAB_COOKIE, 'all');
    render();
    await settle();
    expect(scrolled.at(-1)).toBe('all');
    await pick('working');
    expect(scrolled.at(-1)).toBe('working');
  } finally {
    Element.prototype.scrollIntoView = saved;
  }
});

test.skipIf(!hasDom)('the arrow keys, Home and End move between the tabs and choose the one they land on, wrapping at the ends', async () => {
  render();
  const press = async (key: string) => {
    act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
    await settle();
  };
  act(() => tabEl('action').focus());
  await press('ArrowRight');
  expect(selected()).toEqual(['working']);
  expectFocusOn(tabEl('working'), 'the Working tab');
  await press('End');
  expect(selected()).toEqual(['all']);
  await press('ArrowRight');
  expect(selected()).toEqual(['action']);
  await press('ArrowLeft');
  expect(selected()).toEqual(['all']);
  await press('Home');
  expect(selected()).toEqual(['action']);
  // Only the chosen tab is in the tab order.
  expect([...document.querySelectorAll<HTMLElement>('[data-lifecycle-tab]')].filter((el) => el.tabIndex === 0).map((el) => el.getAttribute('data-lifecycle-tab'))).toEqual(['action']);
});
