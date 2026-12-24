/**
 * Rename… on a coordinator's sidebar entry (CoordinatorNavMore.tsx, CoordinatorParts.tsx `NavEntry`,
 * renameCoordinator.ts), on the real Sidebar, the Inbox's routes behind a fetch stand-in; no Inbox is started.
 *
 * What this catches: a name saved elsewhere than its chat's rename, or to this Inbox when the coordinator lives on a
 * linked computer; the old name left on the entry after a save; an empty or too long name sent; Escape or leaving the
 * field saving; a refused save closing the field or saying nothing; focus left on the page, or pulled from where the
 * person moved it; Rename… offered for a linked computer that takes no thread names.
 *
 * DOM-gated: runs under DOM_TESTS=1 (happy-dom), from tests/dom-test-list.txt.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { InboxCoordinator } from '../../shared/inbox/coordinator-types';
import { expectFocusOn } from '../../../tests/helpers/focus';

const hasDom = typeof document !== 'undefined';
if (hasDom) (window as unknown as { happyDOM: { setURL: (url: string) => void } }).happyDOM.setURL('http://127.0.0.1:4000/');
const { Sidebar } = (hasDom ? await import('../components/Sidebar') : {}) as typeof import('../components/Sidebar');
const { SidebarProvider } = (hasDom ? await import('../shell/sidebar') : {}) as typeof import('../shell/sidebar');
const { setCoordinatorsForTest, resetCoordinatorsForTest } = await import('./coordinatorStore');
const { resetMachineRoutes, setLinkedMachines } = await import('../inboxUrl');
const { setMoveWindowHost } = await import('../thread/threadMove');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');

const STUDIO = 'ibx_01JZSTVD10000000000000000S';
const ID = 'coo_01KBZ0000000000000000000AB';
const CHAT = 'msg_01M62DTT05NJ59ZR4AJCDJ70XK';
const record = (over: Partial<InboxCoordinator> = {}): InboxCoordinator => ({ id: ID, thread_id: CHAT, name: 'Release week', created_at: new Date().toISOString(), managed: [], ...over });

let root: Root | null = null;
const realFetch = globalThis.fetch;
let kept: InboxCoordinator;
let posts: { path: string; name: unknown }[] = [];
let refuse = false;
let said: string[] = [];
let toasts: string[] = [];

beforeEach(() => {
  if (!hasDom) return;
  posts = [];
  said = [];
  toasts = [];
  refuse = false;
  setMoveWindowHost({ showToast: (toast) => void toasts.push(String(toast.lead)), dismissToast: () => {}, refreshList: async () => {}, say: (text) => void said.push(text), latestRef: { current: null } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), 'http://127.0.0.1:4000');
    if (init?.method === 'POST' && pathname.endsWith('/name')) {
      const { name } = JSON.parse(String(init.body)) as { name: string };
      posts.push({ path: pathname, name });
      if (refuse) return Response.json({ error: 'Another open thread in this project is already named "Night desk".', code: 'thread_name_taken' }, { status: 409 });
      kept = { ...kept, name };
      return Response.json({ thread_id: CHAT, thread_name: name });
    }
    if (pathname === '/api/inbox/coordinators') return Response.json({ serverSession: 's', coordinators: [kept] });
    return Response.json({ error: 'not here' }, { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  if (!hasDom) return;
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  globalThis.fetch = realFetch;
  resetCoordinatorsForTest();
});

const wait = (ms = 30) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
async function until(done: () => boolean, what: string) {
  const end = Date.now() + 2_000;
  while (!done() && Date.now() < end) await wait(10);
  if (!done()) throw new Error(`never: ${what}`);
}

const more = () => document.querySelector<HTMLButtonElement>(`[data-coordinator-more="${ID}"]`);
const entry = () => document.querySelector<HTMLElement>(`[data-coordinator-nav="${ID}"]`);
const field = () => document.querySelector<HTMLInputElement>('.ib-co-navrow input[aria-label="Coordinator name"]');

async function sidebar(coordinator: InboxCoordinator) {
  kept = coordinator;
  setCoordinatorsForTest(true, [coordinator]);
  const host = document.createElement('div');
  host.className = 'pn-inbox';
  document.body.appendChild(host);
  const noop = () => {};
  root = createRoot(host);
  act(() =>
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <SidebarProvider>
          <Sidebar page="inbox" projectId={null} openThreadId={null} inboxCount={0} projects={[]} projectCounts={new Map()} update={null} restarting={false} updated={null} onInbox={noop} onProject={noop} onSettings={noop} onUpdate={noop} onWhatsNew={noop} />
        </SidebarProvider>
      </QueryClientProvider>,
    ),
  );
  await until(() => more() !== null, 'its "…"');
}

/** Enter on a focused control, as a browser does it. */
async function enter(target: HTMLElement) {
  await act(async () => {
    target.focus();
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    if (target.tagName === 'BUTTON') target.click();
    target.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
  });
}
async function openMenu() {
  await enter(more()!);
  await until(() => !!document.querySelector(`[data-coordinator-menu="${ID}"]`), 'its menu');
  return document.querySelector<HTMLElement>(`[data-coordinator-menu="${ID}"]`)!;
}
async function startRename() {
  await enter((await openMenu()).querySelector<HTMLElement>('[data-coordinator-rename]')!);
  await until(() => field() !== null, 'the field');
  await wait();
  return field()!;
}
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
    field()!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function key(name: string) {
  await act(async () => void field()!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));
  await wait();
}

test.skipIf(!hasDom)('Rename… turns the entry into a field holding its name; Enter saves it as its chat\'s rename, the entry says it, and focus is on its "…"', async () => {
  await sidebar(record());
  const input = await startRename();
  expect(input.value).toBe('Release week');
  expectFocusOn(input, 'the name field, after the menu closed');
  await type('  Night   desk ');
  await key('Enter');
  expect(posts).toEqual([{ path: `/api/inbox/threads/${CHAT}/name`, name: 'Night desk' }]);
  expect(field()).toBeNull();
  expect(entry()!.textContent).toContain('Night desk');
  expect(more()!.getAttribute('aria-label')).toBe('Night desk options');
  expect(said).toEqual(['Renamed to Night desk.']);
  expectFocusOn(more(), 'its "…", after Enter');
});

test.skipIf(!hasDom)('an empty or too long name is refused and said, with nothing sent; Escape keeps the old name, focus on its "…"', async () => {
  await sidebar(record());
  await startRename();
  for (const bad of ['   ', 'x'.repeat(121)]) {
    await type(bad);
    await key('Enter');
    expect(field()!.getAttribute('aria-invalid')).toBe('true');
  }
  expect(said).toHaveLength(2);
  await type('Night desk');
  await key('Escape');
  expect(field()).toBeNull();
  expect(entry()!.textContent).toContain('Release week');
  expect(posts).toEqual([]);
  expectFocusOn(more(), 'its "…", after Escape');
});

test.skipIf(!hasDom)('leaving the field cancels, and focus stays where the person went', async () => {
  await sidebar(record());
  await startRename();
  await type('Night desk');
  const reply = document.body.appendChild(document.createElement('textarea'));
  await act(async () => reply.focus());
  await wait();
  expect(field()).toBeNull();
  expect(posts).toEqual([]);
  expectFocusOn(reply, 'the box the person moved to');
});

test.skipIf(!hasDom)('a refused save says why and keeps the field with the typed name; the entry keeps its old name', async () => {
  refuse = true;
  await sidebar(record());
  await startRename();
  await type('Night desk');
  await key('Enter');
  expect(posts).toHaveLength(1);
  expect(toasts).toEqual(['Another open thread in this project is already named "Night desk".']);
  expect(field()!.value).toBe('Night desk');
  expectFocusOn(field(), 'the field, after a refusal');
  await key('Escape');
  expect(entry()!.textContent).toContain('Release week');
});

test.skipIf(!hasDom)("a linked computer's coordinator is renamed on that computer; one that takes no thread names offers no Rename…", async () => {
  const linked = (marks: string[]) => setLinkedMachines([{ id: STUDIO, name: 'Studio', state: 'online', marks }]);
  try {
    linked(['coordinators']);
    await sidebar(record({ machine: STUDIO }));
    expect((await openMenu()).querySelector('[data-coordinator-rename]')).toBeNull();
    act(() => root!.unmount());
    document.body.innerHTML = '';
    linked(['coordinators', 'thread-name']);
    await sidebar(record({ machine: STUDIO }));
    await startRename();
    await type('Night desk');
    await key('Enter');
    expect(posts).toEqual([{ path: `/api/inbox/m/${STUDIO}/threads/${CHAT}/name`, name: 'Night desk' }]);
    expect(entry()!.textContent).toContain('Night desk');
  } finally {
    resetMachineRoutes();
  }
});
