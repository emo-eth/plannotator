/**
 * Mark finished, Mark rejected, Mark working, Mark stalled and Clear state (GRO-509) in the row's menu and the open
 * thread's ⋯, on the real menus and the real write (data/actions/lifecycle.ts), with the Inbox's lifecycle route stubbed.
 *
 * What regresses: an item offered for the state the row is in (Mark finished on a finished row), Clear state without a
 * mark standing, the items on a linked machine's row (its lifecycle lives there), an item posting another state than its
 * words say, Undo posting anything but the `before` the server answered, the list not read again after a write, a
 * refused write drawing a toast instead of the error.
 *
 * DOM-gated: runs under DOM_TESTS=1 (happy-dom), from tests/dom-test-list.txt.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InboxListRow, InboxThread } from '@plannotator/core/inbox-types';
import type { InboxLifecycleWrite } from '@plannotator/core/inbox-lifecycle';
import { resetMachineRoutes } from './inboxUrl';
import type { InboxToastModel } from './components/Toast';
import type { LifecycleHost } from './lifecycleMenu';

const hasDom = typeof document !== 'undefined';
// Dynamic: these modules touch the DOM at load, and the file must still load (and skip) without DOM_TESTS.
const { ThreadRowMenu } = (hasDom ? await import('./components/RowMenu') : {}) as typeof import('./components/RowMenu');
const { ThreadMore } = (hasDom ? await import('./components/CopyMenus') : {}) as typeof import('./components/CopyMenus');
const { useLifecycleHost } = (hasDom ? await import('./data/actions/lifecycle') : {}) as typeof import('./data/actions/lifecycle');
const { LifecycleContext, isLifecycleAct, lifecycleActs } = (hasDom ? await import('./lifecycleMenu') : {}) as typeof import('./lifecycleMenu');

const THREAD_ID = 'msg_01M62DTT05NJ59ZR4AJCDJ70XK';
const MACHINE = 'ibx_01M62DTW6WCYD3ZH6Z17MFMA8G';
const NOW = '2026-12-10T10:00:00.000Z';
const MARK = { state: 'working', at: NOW, by: 'person' } as const;

let root: Root | null = null;
let host: HTMLElement | null = null;
let savedFetch: typeof fetch | null = null;
let posts: { path: string; body: Record<string, unknown> }[] = [];
let toasts: Omit<InboxToastModel, 'id'>[] = [];
let errors: unknown[] = [];
let written: string[][] = [];
/** What the stubbed route answers as `before`, or a refusal. */
let answer: { before: InboxLifecycleWrite['before'] } | 'refuse' = { before: { mark: null, archived: false } };

afterEach(() => {
  if (!hasDom) return;
  if (savedFetch) globalThis.fetch = savedFetch;
  savedFetch = null;
  posts = [];
  toasts = [];
  errors = [];
  written = [];
  answer = { before: { mark: null, archived: false } };
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = '';
  resetMachineRoutes();
});

function stubRoute() {
  savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (init?.method === 'POST' && path.endsWith('/lifecycle')) {
      posts.push({ path, body: JSON.parse(String(init.body)) });
      if (answer === 'refuse') return Response.json({ error: { code: 'thread_not_found', message: 'No such thread.' } }, { status: 404 });
      return Response.json({ thread_id: THREAD_ID, before: answer.before, lifecycle: { state: 'working', moved_at: NOW } });
    }
    return Response.json({});
  }) as typeof fetch;
}

function row(over: Partial<InboxListRow> = {}): InboxListRow {
  return {
    thread_id: THREAD_ID,
    subject: 'Offline sync',
    section: 'quiet',
    unseen: 0,
    unread: false,
    answered_not_sent: false,
    resolved_at: null,
    read_at: null,
    back_from_archive: false,
    questions: { open: 0 },
    last_at: NOW,
    project: { id: 'prj_1', name: 'notes' },
    lifecycle: { state: 'working', moved_at: NOW },
    ...over,
  } as unknown as InboxListRow;
}

function Wired({ rowNow, children }: { rowNow: InboxListRow; children: (mark: LifecycleHost) => ReactNode }) {
  const lifecycle = useLifecycleHost({
    rowOf: (id) => (id === rowNow.thread_id ? rowNow : null),
    showToast: (toast) => toasts.push(toast),
    showError: (cause) => errors.push(cause),
    afterWrite: async (ids) => void written.push([...(ids ?? [])]),
    say: () => {},
  });
  return <LifecycleContext.Provider value={lifecycle}>{children(lifecycle)}</LifecycleContext.Provider>;
}

function frame(children: ReactNode) {
  stubRoute();
  host = document.createElement('div');
  host.className = 'pn-inbox';
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
    root.render(<QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>);
  });
}

const wait = (ms: number) =>
  act(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  });
async function until(done: () => boolean, what: string) {
  const end = Date.now() + 2_000;
  while (!done() && Date.now() < end) await wait(10);
  if (!done()) throw new Error(`never: ${what}`);
}

/** The thread's row menu: a right-click on its row. */
function rowMenuFrame(rowNow: InboxListRow) {
  frame(
    <Wired rowNow={rowNow}>
      {(lifecycle) => (
        <ThreadRowMenu className="ib-lbody" rowOf={(id) => (id === rowNow.thread_id ? rowNow : null)} canMarkRead={false} held={false} onAction={(r, action) => void (isLifecycleAct(action) && lifecycle.mark(r, action))} onTarget={() => {}}>
          <div data-row={rowNow.thread_id}>
            <button type="button" data-thread-id={rowNow.thread_id}>
              {rowNow.subject}
            </button>
          </div>
        </ThreadRowMenu>
      )}
    </Wired>,
  );
}

async function openRowMenu() {
  await act(async () => {
    document.querySelector<HTMLElement>('[data-thread-id]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 300, clientY: 200 }));
  });
  await until(() => !!document.querySelector('[data-row-menu]'), 'the row menu');
  return document.querySelector<HTMLElement>('[data-row-menu]')!;
}

function threadMenuFrame(rowNow: InboxListRow, archived = false) {
  const thread = { thread_id: THREAD_ID, subject: rowNow.subject, project: { id: 'prj_1', name: 'notes' }, messages: [{ id: THREAD_ID }] } as unknown as InboxThread;
  frame(
    <Wired rowNow={rowNow}>{() => <ThreadMore thread={thread} linkOf={() => ''} phone={false} archive={{ archived, onToggle: () => {} }} />}</Wired>,
  );
}

async function press(target: HTMLElement) {
  await act(async () => {
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    target.click();
  });
}

async function openThreadMenu() {
  await press(document.querySelector<HTMLElement>('[data-thread-more]')!);
  await until(() => !!document.querySelector('[data-thread-menu]'), 'the ⋯ menu');
  return document.querySelector<HTMLElement>('[data-thread-menu]')!;
}

const words = (menu: HTMLElement) => [...menu.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim() ?? '');
const stateWords = (menu: HTMLElement) => words(menu).filter((w) => /^(Mark (finished|rejected|working|stalled)|Clear state)$/.test(w));

describe.skipIf(!hasDom)('lifecycle items in the row menu', () => {
  test('follow Archive, offering every mark but the row\'s own state, and no Clear state without a mark', async () => {
    rowMenuFrame(row({ lifecycle: { state: 'working', moved_at: NOW } }));
    const menu = await openRowMenu();
    expect(words(menu).slice(-4)).toEqual(['Archive', 'Mark finished', 'Mark rejected', 'Mark stalled']);
    expect(stateWords(menu)).toEqual(['Mark finished', 'Mark rejected', 'Mark stalled']);
  });

  test('a mark standing adds Clear state, and the marked state is left out', async () => {
    rowMenuFrame(row({ lifecycle: { state: 'stalled', mark: { state: 'stalled', at: NOW, by: 'person' }, moved_at: NOW } }));
    expect(stateWords(await openRowMenu())).toEqual(['Mark finished', 'Mark rejected', 'Mark working', 'Clear state']);
  });

  test('an archived finished row leaves out Mark finished; one marked rejected leaves out Mark rejected', async () => {
    rowMenuFrame(row({ resolved_at: NOW, lifecycle: { state: 'finished', moved_at: NOW } }));
    expect(stateWords(await openRowMenu())).toEqual(['Mark rejected', 'Mark working', 'Mark stalled']);
    act(() => root?.unmount());
    host?.remove();
    rowMenuFrame(row({ resolved_at: NOW, lifecycle: { state: 'rejected', mark: { state: 'rejected', at: NOW, by: 'person' }, moved_at: NOW } }));
    expect(stateWords(await openRowMenu())).toEqual(['Mark finished', 'Mark working', 'Mark stalled', 'Clear state']);
  });

  test('a row with no lifecycle on it reads its state as the window does (archived: finished)', () => {
    const archived = row({ resolved_at: NOW, lifecycle: undefined });
    expect(lifecycleActs(archived, Date.parse(NOW))).toEqual(['mark-rejected', 'mark-working', 'mark-stalled']);
  });

  test('a linked machine\'s row offers none, whatever its state', async () => {
    rowMenuFrame(row({ machine: MACHINE } as Partial<InboxListRow>));
    const menu = await openRowMenu();
    expect(menu.querySelector('[data-row-action="archive"]')).not.toBeNull();
    expect(stateWords(menu)).toEqual([]);
  });

  test('each item posts its own state, refreshes the list and says so with the subject; Undo posts the restore the server answered', async () => {
    const cases = [
      ['mark-finished', 'finished', 'Marked finished'],
      ['mark-rejected', 'rejected', 'Marked rejected'],
      ['mark-stalled', 'stalled', 'Marked stalled'],
    ] as const;
    for (const [action, state, lead] of cases) {
      const before = { mark: { state: 'working', at: NOW, by: 'person' } as const, archived: false };
      answer = { before };
      rowMenuFrame(row());
      const menu = await openRowMenu();
      await press(menu.querySelector<HTMLElement>(`[data-row-action="${action}"]`)!);
      await until(() => toasts.length === 1, 'the toast');
      expect(posts).toEqual([{ path: `/api/inbox/threads/${THREAD_ID}/lifecycle`, body: { state } }]);
      expect(written).toEqual([[THREAD_ID]]);
      expect(toasts[0]).toMatchObject({ icon: 'check', lead, detail: '“Offline sync”' });
      toasts[0]!.onUndo!();
      await until(() => posts.length === 2, 'the Undo post');
      expect(posts[1]!.body).toEqual({ restore: before });
      await until(() => written.length === 2, 'the list read after Undo');
      act(() => root?.unmount());
      host?.remove();
      document.body.innerHTML = '';
      posts = [];
      toasts = [];
      written = [];
    }
  });

  test('Clear state posts a null state and says "State cleared"', async () => {
    rowMenuFrame(row({ lifecycle: { state: 'working', mark: MARK, moved_at: NOW } }));
    await press((await openRowMenu()).querySelector<HTMLElement>('[data-row-action="clear-state"]')!);
    await until(() => toasts.length === 1, 'the toast');
    expect(posts[0]!.body).toEqual({ state: null });
    expect(toasts[0]!.lead).toBe('State cleared');
  });

  test('a refused write shows the error, not a toast, and reads nothing again', async () => {
    answer = 'refuse';
    rowMenuFrame(row());
    await press((await openRowMenu()).querySelector<HTMLElement>('[data-row-action="mark-finished"]')!);
    await until(() => errors.length === 1, 'the error');
    expect(toasts).toEqual([]);
    expect(written).toEqual([]);
  });
});

describe.skipIf(!hasDom)('lifecycle items in the thread\'s ⋯ menu', () => {
  test('after Archive thread, for the row\'s state, with Clear state while a mark stands', async () => {
    threadMenuFrame(row({ lifecycle: { state: 'working', mark: MARK, moved_at: NOW } }));
    const menu = await openThreadMenu();
    expect(words(menu).slice(-5)).toEqual(['Archive thread', 'Mark finished', 'Mark rejected', 'Mark stalled', 'Clear state']);
  });

  test('a linked machine\'s thread has none; the Archive item stays', async () => {
    threadMenuFrame(row({ machine: MACHINE } as Partial<InboxListRow>));
    const menu = await openThreadMenu();
    expect(stateWords(menu)).toEqual([]);
    expect(menu.querySelector('[data-thread-archive-item]')).not.toBeNull();
  });

  test('an item posts its state for the open thread and its Undo restores', async () => {
    const before = { mark: null, archived: true };
    answer = { before };
    threadMenuFrame(row({ resolved_at: NOW, lifecycle: { state: 'finished', moved_at: NOW } }), true);
    const menu = await openThreadMenu();
    await press(menu.querySelector<HTMLElement>('[data-thread-lifecycle-item="mark-working"]')!);
    await until(() => toasts.length === 1, 'the toast');
    expect(posts[0]).toEqual({ path: `/api/inbox/threads/${THREAD_ID}/lifecycle`, body: { state: 'working' } });
    expect(toasts[0]).toMatchObject({ lead: 'Marked working', detail: '“Offline sync”' });
    toasts[0]!.onUndo!();
    await until(() => posts.length === 2, 'the Undo post');
    expect(posts[1]!.body).toEqual({ restore: before });
  });
});
