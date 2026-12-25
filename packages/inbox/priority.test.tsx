/**
 * The person's Priority as the window draws it: the whole window (InboxApp)
 * over a REAL Inbox in a temp data dir (its own process,
 * tests/helpers/inbox-dom-server.ts). What is proved: Add to Priority in the
 * row menu moves the row into a Priority group drawn first, with its toast and
 * live line, and Undo takes it out; Remove says where the row went back to,
 * and its Undo puts back the first time of the add; an archive drops the add
 * and Archive's Undo brings it back; an older Inbox (rows without a
 * `priority` key) shows no item and no group; a Stopped thread in Priority is
 * drawn once with its marks, the Stopped header no longer counts it and the
 * sidebar count does not change; a project's page whose rows hold no
 * Priority row draws no Priority group; and an agent's first level
 * (send_message `priority: 0`) draws its chip, never over the person's level.
 *
 * DOM-gated: runs under DOM_TESTS=1 (happy-dom), from tests/dom-test-list.txt.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import type { FileSink } from 'bun';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InboxListSection } from '@plannotator/core/inbox-types';
import { resetListGroupsForTests } from './listGroups';
import { SERVER_SCRIPT } from '../../tests/helpers/inbox-dom-server-script';

const hasDom = typeof document !== 'undefined';
const { InboxApp } = (hasDom ? await import('./App') : {}) as typeof import('./App');
const { resetListViewForTests, writeListView } = (hasDom ? await import('./listView') : {}) as typeof import('./listView');
const { resetListReads } = (hasDom ? await import('./api') : {}) as typeof import('./api');

type World = { project: string; stopped: string; waiting: string };
let child: ReturnType<typeof Bun.spawn> | null = null;
let port = 0;
let worlds: World[] = [];
let ids: World;
let dir: string | null = null;
let root: Root | null = null;
let host: HTMLElement | null = null;
let savedFetch: typeof fetch;
let savedEventSource: unknown;
/** While set, list reads come back as an Inbox from before Priority answers them: no `priority` key on any row. */
let older = false;

function loopback(path: string, method = 'GET', body?: string): Promise<{ status: number; text: string }> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { 'Content-Type': 'application/json', Host: `127.0.0.1:${port}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => done({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    if (body) req.write(body);
    req.end();
  });
}

interface ListModel {
  serverSession: string;
  sections: InboxListSection[];
}
const serverList = async () => JSON.parse((await loopback('/api/inbox/threads?archived=exclude')).text) as ListModel;
const serverRow = async (id: string) => (await serverList()).sections.flatMap((s) => s.threads).find((r) => r.thread_id === id) ?? null;
async function addOnServer(id: string) {
  const { serverSession } = await serverList();
  expect((await loopback(`/api/inbox/threads/${id}/priority`, 'POST', JSON.stringify({ serverSession, priority: true }))).status).toBe(200);
}

/** An older Inbox's answer: the same JSON with every row's `priority` key gone. */
function withoutPriority(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPriority);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) if (key !== 'priority') out[key] = withoutPriority(inner);
  return out;
}

const TESTS = 10;

/** The server's stdout after its first line: each stdin command's answer, one JSON line. */
let replies: ReadableStreamDefaultReader<Uint8Array> | null = null;
let buffered = '';
async function command<T>(value: unknown): Promise<T> {
  (child!.stdin as FileSink).write(`${JSON.stringify(value)}\n`);
  (child!.stdin as FileSink).flush();
  while (!buffered.includes('\n')) {
    const { value: chunk, done } = await replies!.read();
    if (done) throw new Error('the Inbox stopped');
    buffered += new TextDecoder().decode(chunk);
  }
  const at = buffered.indexOf('\n');
  const line = buffered.slice(0, at);
  buffered = buffered.slice(at + 1);
  return JSON.parse(line) as T;
}

beforeAll(async () => {
  if (!hasDom) return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'plannotator-inbox-priority-dom-')));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'tailscale'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'bin', 'tailscale'), 0o755);
  child = Bun.spawn(['bun', SERVER_SCRIPT, join(dir, 'data'), join(dir, 'projects'), String(TESTS)], {
    env: { ...process.env, DOM_TESTS: '0', PLANNOTATOR_DATA_DIR: join(dir, 'data'), HOME: dir, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  });
  replies = (child.stdout as ReadableStream<Uint8Array>).getReader();
  while (!buffered.includes('\n')) {
    const { value, done } = await replies.read();
    if (done) throw new Error('the Inbox did not start');
    buffered += new TextDecoder().decode(value);
  }
  const at = buffered.indexOf('\n');
  const started = JSON.parse(buffered.slice(0, at).trim()) as { port: number; worlds: World[] };
  buffered = buffered.slice(at + 1);
  port = started.port;
  worlds = started.worlds;
});

afterAll(async () => {
  if (!hasDom) return;
  child?.kill();
  await child?.exited;
  child = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

beforeEach(() => {
  if (!hasDom) return;
  ids = worlds.shift()!;
  older = false;
  // Each test reads the whole list first: a kept list would carry the rows of the test before (and their `priority`).
  resetListReads();
  savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    const answer = await loopback(path, method, init?.body ? String(init.body) : undefined);
    const text = older && method === 'GET' && path.startsWith('/api/inbox/threads') ? JSON.stringify(withoutPriority(JSON.parse(answer.text))) : answer.text;
    return new Response(text, { status: answer.status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  savedEventSource = (globalThis as Record<string, unknown>).EventSource;
  (globalThis as Record<string, unknown>).EventSource = class {
    addEventListener() {}
    close() {}
  };
  window.location.hash = '';
  writeListView('grouped');
});

afterEach(() => {
  if (!hasDom) return;
  act(() => root?.unmount());
  host?.remove();
  // Which groups are closed is kept for the page (listGroups.ts): each test starts as a first visit.
  resetListGroupsForTests();
  writeListView('list');
  resetListViewForTests();
  root = null;
  host = null;
  globalThis.fetch = savedFetch;
  (globalThis as Record<string, unknown>).EventSource = savedEventSource;
  document.body.innerHTML = '';
});

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function renderApp(hash = '', first = ids.waiting) {
  window.location.hash = hash;
  host = document.createElement('div');
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
    root.render(<InboxApp />);
  });
  await until(() => !!rowButton(first), 'the list');
}

const rowButton = (id: string) => document.querySelector<HTMLElement>(`.ib-lbody [data-thread-id="${id}"]`);
const drawnIn = (id: string) => rowButton(id)?.closest('[data-section-id]')?.getAttribute('data-section-id') ?? null;
const groups = () => [...document.querySelectorAll('.ib-lbody [data-section-id]')].map((g) => g.getAttribute('data-section-id'));
const header = (group: string) => document.querySelector<HTMLElement>(`.ib-lbody [data-section-id="${group}"]`);
const menu = () => document.querySelector<HTMLElement>('[data-row-menu]');
const items = () => [...(menu()?.querySelectorAll('[role="menuitem"]') ?? [])].map((el) => el.textContent?.trim());
const toast = () => document.querySelector<HTMLElement>('[data-inbox-toast]');
const live = () => document.querySelector<HTMLElement>('[data-inbox-live]')?.textContent ?? '';

async function openMenu(id: string) {
  await act(async () => {
    rowButton(id)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 300, clientY: 200 }));
  });
  await until(() => menu()?.getAttribute('data-row-menu') === id, 'the menu');
}

async function choose(action: string) {
  const el = menu()!.querySelector<HTMLElement>(`[data-row-action="${action}"]`)!;
  await act(async () => el.click());
}

async function undo() {
  const button = toast()!.querySelector<HTMLElement>('[data-toast-undo]')!;
  await act(async () => button.click());
}

test.skipIf(!hasDom)('Add to Priority moves the row into a Priority group drawn first, with its toast; Undo takes it out', async () => {
  await renderApp();
  const subject = (await serverRow(ids.waiting))!.subject;
  expect(groups()).not.toContain('priority');
  await openMenu(ids.waiting);
  expect(items().slice(0, 4)).toEqual(['Open in its own tab', 'Select', 'Star thread', 'Add to Priority']);
  await choose('priority-add');

  await until(() => drawnIn(ids.waiting) === 'priority', 'the row in Priority');
  expect(groups()[0]).toBe('priority');
  expect(header('priority')!.getAttribute('aria-label')).toBe('Priority');
  expect(document.querySelectorAll(`.ib-lbody [data-thread-id="${ids.waiting}"]`)).toHaveLength(1);
  expect((await serverRow(ids.waiting))!.priority).toMatchObject({ person: true, ask: null });
  await until(() => toast()?.textContent?.includes('Added to Priority') === true, 'the toast');
  expect(toast()!.textContent).toContain(`“${subject}”`);
  await until(() => live().includes(`Added “${subject}” to Priority.`), 'the live line');

  await undo();
  await until(() => drawnIn(ids.waiting) === 'waiting', 'the row back in Waiting');
  expect(groups()).not.toContain('priority');
  expect((await serverRow(ids.waiting))!.priority).toBeNull();
  await until(() => live().includes('Removed from Priority again.'), 'the live line');
});

test.skipIf(!hasDom)('Clear its ranking is offered on a waiting thread an agent ranked, and takes it out of the ranking; Undo ranks it again', async () => {
  const { serverSession } = await serverList();
  expect((await loopback(`/api/inbox/threads/${ids.waiting}/priority`, 'POST', JSON.stringify({ serverSession, item: true, priority: { why: 'Holds up the release' } }))).status).toBe(200);
  const ranked = async () => ((await serverList()) as unknown as { ranking: { thread_id: string }[] }).ranking.map((entry) => entry.thread_id);
  await renderApp();
  await openMenu(ids.waiting);
  expect(items()).toContain('Clear its ranking');
  await choose('priority-remove');
  await until(async () => !(await ranked()).includes(ids.waiting), 'it out of the ranking');
  await until(() => toast()?.textContent?.includes('Ranking cleared') === true, 'the toast');
  await undo();
  await until(async () => (await ranked()).includes(ids.waiting), 'it ranked again');
});

test.skipIf(!hasDom)('Remove from Priority puts the row back in its section; its Undo puts back the first time of the add', async () => {
  await addOnServer(ids.waiting);
  const first = (await serverRow(ids.waiting))!.priority!.at;
  const subject = (await serverRow(ids.waiting))!.subject;
  await renderApp();
  expect(drawnIn(ids.waiting)).toBe('priority');
  await openMenu(ids.waiting);
  expect(items().slice(0, 4)).toEqual(['Open in its own tab', 'Select', 'Star thread', 'Remove from Priority']);
  await choose('priority-remove');

  await until(() => drawnIn(ids.waiting) === 'waiting', 'the row back in Waiting');
  await until(() => toast()?.textContent?.includes('Removed from Priority') === true, 'the toast');
  await until(() => live().includes(`Removed “${subject}” from Priority.`), 'the live line');
  expect((await serverRow(ids.waiting))!.priority).toBeNull();

  await undo();
  await until(() => drawnIn(ids.waiting) === 'priority', 'the row back in Priority');
  expect((await serverRow(ids.waiting))!.priority).toEqual({ person: true, at: first, ask: null, level: 1, rank: 0 });
  await until(() => live().includes('Back in Priority.'), 'the live line');
});

test.skipIf(!hasDom)("an archive drops the add; Archive's Undo brings the row back into Priority with its first time", async () => {
  await addOnServer(ids.waiting);
  const first = (await serverRow(ids.waiting))!.priority!.at;
  await renderApp();
  await openMenu(ids.waiting);
  await choose('archive');
  await until(async () => (await serverRow(ids.waiting)) === null, 'the archive');
  await until(() => toast()?.querySelector('[data-toast-undo]') != null, "the archive's toast");

  await undo();
  await until(async () => (await serverRow(ids.waiting))?.priority?.at === first, 'the add back with its first time');
  await until(() => drawnIn(ids.waiting) === 'priority', 'the row back in Priority');
});

test.skipIf(!hasDom)('an older Inbox (no `priority` key on rows): no item and no group', async () => {
  // Added on this Inbox, read as an older one answers: nothing of it shows.
  await addOnServer(ids.waiting);
  older = true;
  await renderApp();
  expect(groups()).not.toContain('priority');
  expect(drawnIn(ids.waiting)).toBe('waiting');
  await openMenu(ids.waiting);
  expect(items()).not.toContain('Add to Priority');
  expect(items()).not.toContain('Remove from Priority');
  expect(menu()!.querySelector('[data-row-action^="priority-"]')).toBeNull();
});

test.skipIf(!hasDom)('a Stopped thread in Priority is drawn once with its marks; the Stopped header stops counting it, the sidebar count does not change', async () => {
  await renderApp();
  const marks = (id: string) => {
    const mark = rowButton(id)!.closest('[data-row]')!.querySelector('[data-wait-step]');
    return [mark?.getAttribute('data-wait-step'), mark?.getAttribute('data-open-count')];
  };
  const stoppedCount = () => header('stopped')?.querySelector('.ib-n')?.textContent ?? null;
  const sidebar = () => document.querySelector('[data-inbox-nav] .ib-n')?.textContent ?? null;
  expect(drawnIn(ids.stopped)).toBe('stopped');
  const before = { marks: marks(ids.stopped), stopped: Number(stoppedCount()), sidebar: sidebar() };
  expect(before.marks[0]).not.toBeNull();

  await openMenu(ids.stopped);
  await choose('priority-add');
  await until(() => drawnIn(ids.stopped) === 'priority', 'the row in Priority');
  expect(document.querySelectorAll(`.ib-lbody [data-thread-id="${ids.stopped}"]`)).toHaveLength(1);
  expect(marks(ids.stopped)).toEqual(before.marks);
  expect(stoppedCount()).toBe(before.stopped > 1 ? String(before.stopped - 1) : null);
  expect(sidebar()).toBe(before.sidebar);
});

test.skipIf(!hasDom)("a project's page whose rows hold no Priority row draws no Priority group; the project's own page does", async () => {
  const other = worlds.shift()!;
  await addOnServer(ids.waiting);
  await renderApp(`#project=${other.project}`, other.waiting);
  expect(groups()).not.toContain('priority');
  act(() => root!.unmount());
  host!.remove();
  await renderApp(`#project=${ids.project}`);
  expect(groups()[0]).toBe('priority');
  expect(drawnIn(ids.waiting)).toBe('priority');
});

test.skipIf(!hasDom)("Priority level in the row menu: a level reorders the group and draws the chip; Move up takes the row above's level; Undo puts it back", async () => {
  await addOnServer(ids.waiting);
  await addOnServer(ids.stopped);
  // Earlier tests share this Inbox and leave their threads in Priority: the group starts empty here, so it is this test's alone.
  const { serverSession, sections } = await serverList();
  for (const row of sections.flatMap((s) => s.threads)) {
    if (row.priority && row.thread_id !== ids.waiting && row.thread_id !== ids.stopped) await loopback(`/api/inbox/threads/${row.thread_id}/priority`, 'POST', JSON.stringify({ serverSession, priority: false }));
  }
  await renderApp();
  const priorityRows = () => [...(header('priority')?.querySelectorAll('[data-thread-id]') ?? [])].map((el) => el.getAttribute('data-thread-id'));
  const chip = (id: string) => rowButton(id)?.querySelector('.ib-plevel')?.textContent ?? null;
  expect(priorityRows()).toEqual([ids.waiting, ids.stopped]);
  expect([chip(ids.waiting), chip(ids.stopped)]).toEqual(['P1', 'P1']);

  // P0 on the second row: it comes first, with its chip, and the toast says the level.
  await openMenu(ids.stopped);
  await act(async () => menu()!.querySelector<HTMLElement>('[data-priority-level-item]')!.click());
  await until(() => !!menu()?.querySelector('[data-priority-levels]'), 'the levels');
  expect([...menu()!.querySelectorAll('[data-priority-level-choice]')].map((el) => el.textContent?.trim())).toEqual(['P0Urgent', 'P1High', 'P2Normal', 'P3Low']);
  expect(menu()!.querySelector('[data-priority-level-on]')!.getAttribute('data-priority-level-choice')).toBe('1');
  await act(async () => menu()!.querySelector<HTMLElement>('[data-priority-level-choice="0"]')!.click());
  await until(() => priorityRows()[0] === ids.stopped, 'the row first in Priority');
  expect(chip(ids.stopped)).toBe('P0');
  await until(() => toast()?.textContent?.includes('Priority P0 · Urgent') === true, 'the toast');
  expect((await serverRow(ids.stopped))!.priority).toMatchObject({ level: 0, rank: 0 });

  // Move up on the P1 row: just before the P0 row, taking P0.
  await openMenu(ids.waiting);
  await act(async () => menu()!.querySelector<HTMLElement>('[data-priority-level-item]')!.click());
  await until(() => !!menu()?.querySelector('[data-priority-move="up"]'), 'Move up');
  expect(menu()!.querySelector('[data-priority-move="down"]')).toBeNull();
  await act(async () => menu()!.querySelector<HTMLElement>('[data-priority-move="up"]')!.click());
  await until(() => priorityRows()[0] === ids.waiting, 'the row moved up');
  expect([chip(ids.waiting), chip(ids.stopped)]).toEqual(['P0', 'P0']);
  await until(() => toast()?.textContent?.includes('Moved up in Priority') === true, 'the toast');

  await undo();
  await until(() => priorityRows()[0] === ids.stopped, 'the row back in its place');
  expect(chip(ids.waiting)).toBe('P1');
  expect((await serverRow(ids.waiting))!.priority).toMatchObject({ level: 1, rank: 0 });
  await until(() => live().includes('Put back in its place.'), 'the live line');
});

test.skipIf(!hasDom)("an agent's first level shows as the row's chip; once the person sets a level, the agent's next level leaves it", async () => {
  const { serverSession, sections } = await serverList();
  for (const row of sections.flatMap((s) => s.threads)) {
    if (row.priority) await loopback(`/api/inbox/threads/${row.thread_id}/priority`, 'POST', JSON.stringify({ serverSession, priority: false }));
  }
  // The agent asks with P0 through send_message (the Inbox's own MCP).
  const sent = await command<{ mcpSent: { priority_level?: number } }>({ mcpSend: { reply_to: ids.waiting, session: 'ses_level', body: 'Deploy is blocked on your call.', priority: 0 } });
  expect(sent.mcpSent.priority_level).toBe(0);
  await renderApp();
  const chip = () => rowButton(ids.waiting)?.querySelector('.ib-plevel')?.textContent ?? null;
  await until(() => drawnIn(ids.waiting) === 'priority', 'the row in Priority');
  expect(chip()).toBe('P0');

  // The person picks P2 from the row menu.
  await openMenu(ids.waiting);
  await act(async () => menu()!.querySelector<HTMLElement>('[data-priority-level-item]')!.click());
  await until(() => !!menu()?.querySelector('[data-priority-levels]'), 'the levels');
  expect(menu()!.querySelector('[data-priority-level-on]')!.getAttribute('data-priority-level-choice')).toBe('0');
  await act(async () => menu()!.querySelector<HTMLElement>('[data-priority-level-choice="2"]')!.click());
  await until(() => chip() === 'P2', 'the P2 chip');

  // The agent says P0 again: the person's P2 stays, on the server and on screen after a fresh read.
  const again = await command<{ mcpSent: { priority_level?: number; priority_level_kept?: boolean } }>({ mcpSend: { reply_to: ids.waiting, session: 'ses_level', body: 'Still blocked.', priority: 0 } });
  expect(again.mcpSent).toMatchObject({ priority_level: 2, priority_level_kept: true });
  expect((await serverRow(ids.waiting))!.priority).toMatchObject({ level: 2 });
  act(() => root?.unmount());
  host?.remove();
  resetListReads();
  await renderApp();
  await until(() => drawnIn(ids.waiting) === 'priority', 'the row in Priority again');
  expect(chip()).toBe('P2');
});
