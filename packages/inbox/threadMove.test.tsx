/**
 * Move to project…: the row menu and the thread's ⋯ ask, one dialog draws, and picking a project
 * posts `/threads/:id/project`. Undo posts the answer's `from`, not the project the row showed.
 *
 * DOM-gated: runs under DOM_TESTS=1 (happy-dom), from tests/dom-test-list.txt. The choice filter is pure and runs either way.
 */
import { afterEach, expect, test } from 'bun:test';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { InboxListRow, InboxThread } from '@plannotator/core/inbox-types';
import type { ListModel, ProjectFolder } from './api';
import type { ProjectWritesHost } from './projectWrites';
import { rememberMachine, resetMachineRoutes, setLinkedMachines, setSelfMachine } from './inboxUrl';
import { canMoveThread } from './data/actions/moveThread';
import { moveProjectChoices, endThreadMove, startThreadMove } from './thread/threadMove';

const hasDom = typeof document !== 'undefined';
// happy-dom only: a static import of the menus reads document at load, and this file also runs without DOM_TESTS.
const { ThreadRowMenu } = (hasDom ? await import('./components/RowMenu') : {}) as typeof import('./components/RowMenu');
const { ThreadMore } = (hasDom ? await import('./components/CopyMenus') : {}) as typeof import('./components/CopyMenus');
const { InboxToast } = (hasDom ? await import('./components/Toast') : {}) as typeof import('./components/Toast');
const { ThreadMoveHost } = (hasDom ? await import('./components/MoveProjectDialog') : {}) as typeof import('./components/MoveProjectDialog');

const MACHINE = 'ibx_01M62DTW6WCYD3ZH6Z17MFMA8G';
const SELF = 'ibx_01M62DTW6WCYD3ZH6Z17MFMA9G';

const folder = (id: string, name: string, extra: Partial<ProjectFolder> = {}): ProjectFolder =>
  ({ id, name, key: name, root: `/code/${name}`, created_at: '2026-11-01T00:00:00.000Z', threads: 1, unread: 0, ...extra }) as ProjectFolder;

const DOCS = folder('prj_docs', 'docs');
const SITE = folder('prj_site', 'docs-site');
const WEB = folder('prj_web', 'web-app');
const OTHER = folder('prj_other', 'other', { machine: MACHINE });
const MERGED = folder('prj_merged', 'old-docs', { merged_into: 'prj_site' });

let root: Root | null = null;
let host: HTMLElement | null = null;
let savedFetch: typeof fetch | null = null;

afterEach(() => {
  if (hasDom) {
    act(() => root?.unmount());
    host?.remove();
    document.body.innerHTML = '';
  }
  root = null;
  host = null;
  endThreadMove();
  resetMachineRoutes();
  if (savedFetch) globalThis.fetch = savedFetch;
  savedFetch = null;
});

test('choices are heads on the thread\'s machine, except the project the row shows', () => {
  expect(moveProjectChoices([DOCS, OTHER, SITE, MERGED, WEB], 'msg_move', 'prj_docs').map((p) => p.id)).toEqual(['prj_site', 'prj_web']);
  setSelfMachine(SELF);
  const mine = folder('prj_mine', 'mine', { machine: SELF });
  expect(moveProjectChoices([DOCS, mine, OTHER], 'msg_move', 'prj_docs').map((p) => p.id)).toEqual(['prj_mine']);
  rememberMachine(['msg_link'], MACHINE);
  setLinkedMachines([{ id: MACHINE, name: 'Mini', marks: ['thread-project'], list_cursor: 1, state: 'online' }]);
  const there = folder('prj_there', 'there', { machine: MACHINE });
  expect(moveProjectChoices([DOCS, there, folder('prj_next', 'next', { machine: MACHINE })], 'msg_link', 'prj_there').map((p) => p.id)).toEqual(['prj_next']);
});

test('this Inbox can always move; a linked machine only once its list says thread-project', () => {
  expect(canMoveThread('msg_local')).toBe(true);
  rememberMachine(['msg_link'], MACHINE);
  setLinkedMachines([{ id: MACHINE, name: 'Mini', marks: ['thread-name'], list_cursor: 1, state: 'online' }]);
  expect(canMoveThread('msg_link')).toBe(false);
  setLinkedMachines([{ id: MACHINE, name: 'Mini', marks: ['thread-project'], list_cursor: 1, state: 'online' }]);
  expect(canMoveThread('msg_link')).toBe(true);
});

function frame(node: ReactNode) {
  act(() => root?.unmount());
  host?.remove();
  host = document.createElement('div');
  host.className = 'pn-inbox';
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
    root.render(<>{node}<ThreadMoveHost {...hostOf(projects)} /></>);
  });
}

function wait(ms: number) {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return act(() => promise);
}

async function until(done: () => boolean, what: string) {
  const end = Date.now() + 2_000;
  while (!done() && Date.now() < end) await wait(10);
  if (!done()) throw new Error(`never: ${what}`);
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

const rowOf = (id: string, projectId = 'prj_docs'): InboxListRow =>
  ({ thread_id: id, subject: 'Move me', section: 'new', project: { id: projectId, name: 'docs' }, unread: true, unseen: 1, answered_not_sent: false, resolved_at: null, read_at: null, questions: { open: 0, picked: 0, stopped: false, holds_up: [] } }) as unknown as InboxListRow;

function menuAround(id = 'msg_move', projectId = 'prj_docs') {
  frame(
    <ThreadRowMenu className="ib-lbody" rowOf={(asked) => (asked === id ? rowOf(id, projectId) : null)} canMarkRead={false} held={false} onAction={() => {}} onTarget={() => {}}>
      <div className="ib-rw" data-row={id}>
        <button type="button" className="ib-row" data-thread-id={id}>Move me</button>
      </div>
    </ThreadRowMenu>,
  );
}

function openRowMenu(id = 'msg_move') {
  const button = document.querySelector<HTMLElement>(`[data-thread-id="${id}"]`)!;
  act(() => {
    button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 20 }));
  });
}

interface Posted { url: string; projectId: string }
const posts: Posted[] = [];
const toasts: { lead?: string; onUndo?: () => void }[] = [];
const said: string[] = [];
let refreshed = 0;

let projects: ProjectFolder[] = [];
function hostOf(projects: ProjectFolder[]): ProjectWritesHost {
  const latestRef = { current: { projects } as ListModel };
  return {
    showToast: (toast) => { toasts.push(toast); },
    dismissToast: () => { toasts.length = 0; },
    refreshList: async () => { refreshed += 1; },
    say: (text) => { said.push(text); },
    latestRef,
  };
}

function stubMove(from = 'prj_member') {
  savedFetch = globalThis.fetch;
  posts.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { project_id?: string };
    posts.push({ url: String(input), projectId: String(body.project_id) });
    return Response.json({ thread_id: 'msg_move', from, to: body.project_id, moved: true });
  }) as typeof fetch;
}

const dialog = () => document.querySelector<HTMLDialogElement>('dialog[data-dialog="thread-move"]');
const options = () => [...document.querySelectorAll<HTMLElement>('[data-thread-move-option]')].map((el) => el.getAttribute('data-thread-move-option'));

test.skipIf(!hasDom)('picking a project posts the route, and Undo posts the answer\'s from', async () => {
  toasts.length = 0;
  said.length = 0;
  refreshed = 0;
  projects = [DOCS, OTHER, SITE, MERGED, WEB];
  stubMove('prj_member');
  menuAround();
  openRowMenu();
  await until(() => !!document.querySelector('[data-thread-move-item]'), 'the move item');
  const labels = [...document.querySelectorAll('[data-row-menu] [role="menuitem"]')].map((el) => el.textContent?.trim());
  expect(labels.indexOf('Move to project…')).toBe(labels.indexOf('Rename thread…') + 1);
  await press(document.querySelector<HTMLElement>('[data-thread-move-item]')!);
  await until(() => !!dialog(), 'the dialog');
  expect(document.querySelectorAll('dialog[data-dialog="thread-move"]').length).toBe(1);
  expect(options()).toEqual(['prj_site', 'prj_web']);
  const filter = dialog()!.querySelector<HTMLInputElement>('[data-thread-move-filter]')!;
  await act(async () => {
    filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  });
  expect(dialog()!.querySelector('[data-thread-move-option="prj_web"]')!.getAttribute('aria-selected')).toBe('true');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(filter, 'web');
    filter.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await until(() => options().join() === 'prj_web', 'the filter');
  await act(async () => {
    filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await until(() => posts.length === 1, 'the move');
  expect(posts[0]).toEqual({ url: '/api/inbox/threads/msg_move/project', projectId: 'prj_web' });
  expect(toasts[0]?.lead).toBe('Moved to web-app');
  expect(said).toEqual(['Moved to web-app.']);
  expect(refreshed).toBe(1);
  expect(dialog()).toBeNull();
  const undo = toasts[0]!.onUndo!;
  frame(<InboxToast toast={{ id: 1, icon: 'check', lead: toasts[0]!.lead!, onUndo: undo }} />);
  await press(document.querySelector<HTMLElement>('[data-toast-undo]')!);
  await until(() => posts.length === 2, 'the undo');
  expect(posts[1]).toEqual({ url: '/api/inbox/threads/msg_move/project', projectId: 'prj_member' });
  expect(said).toContain('Move undone.');
});

test.skipIf(!hasDom)('a linked thread posts through its door, and an older machine offers no item', async () => {
  rememberMachine(['msg_link'], MACHINE);
  setLinkedMachines([{ id: MACHINE, name: 'Mini', marks: ['thread-name'], list_cursor: 1, state: 'online' }]);
  menuAround('msg_link', 'prj_there');
  openRowMenu('msg_link');
  await wait(30);
  expect(document.querySelector('[data-thread-move-item]')).toBeNull();
  setLinkedMachines([{ id: MACHINE, name: 'Mini', marks: ['thread-project'], list_cursor: 1, state: 'online' }]);
  const there = folder('prj_there', 'there', { machine: MACHINE });
  const next = folder('prj_next', 'next', { machine: MACHINE });
  projects = [DOCS, there, next];
  stubMove('prj_there');
  menuAround('msg_link', 'prj_there');
  openRowMenu('msg_link');
  await until(() => !!document.querySelector('[data-thread-move-item]'), 'the linked item');
  await press(document.querySelector<HTMLElement>('[data-thread-move-item]')!);
  await until(() => !!dialog(), 'the linked dialog');
  expect(options()).toEqual(['prj_next']);
  await press(document.querySelector<HTMLElement>('[data-thread-move-option="prj_next"]')!);
  await until(() => posts.length === 1, 'the linked move');
  expect(posts[0]!.url).toBe(`/api/inbox/m/${MACHINE}/threads/msg_link/project`);
  expect(posts[0]!.projectId).toBe('prj_next');
});

test.skipIf(!hasDom)('the row menu and the thread menu share one dialog', async () => {
  projects = [DOCS, SITE];
  const thread = { thread_id: 'msg_move', subject: 'Move me', project: { id: 'prj_docs', name: 'docs' }, messages: [] } as unknown as InboxThread;
  frame(
    <>
      <ThreadRowMenu className="ib-lbody" rowOf={() => rowOf('msg_move')} canMarkRead={false} held={false} onAction={() => {}} onTarget={() => {}}>
        <button type="button" data-thread-id="msg_move">Move me</button>
      </ThreadRowMenu>
      <ThreadMore thread={thread} linkOf={() => ''} phone={false} />
    </>,
  );
  act(() => startThreadMove('msg_move', 'prj_docs'));
  await until(() => !!dialog(), 'the shared dialog');
  expect(document.querySelectorAll('dialog[data-dialog="thread-move"]').length).toBe(1);
  await press(document.querySelector<HTMLElement>('[data-thread-move-cancel]')!);
  await until(() => !dialog(), 'the dialog to close');
});
