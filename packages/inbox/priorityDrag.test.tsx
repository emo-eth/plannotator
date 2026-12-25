import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { InboxListSection } from '@plannotator/core/inbox-types';

const hasDom = typeof document !== 'undefined';
const { InboxApp } = (hasDom ? await import('./App') : {}) as typeof import('./App');
const { resetListViewForTests, writeListView } = (hasDom ? await import('./listView') : {}) as typeof import('./listView');
const { resetListReads } = (hasDom ? await import('./api') : {}) as typeof import('./api');
const { setThreadDragHitTestForTests } = (hasDom ? await import('./threadDrag') : {}) as typeof import('./threadDrag');
const { resetListGroupsForTests } = (hasDom ? await import('./listGroups') : {}) as typeof import('./listGroups');
let child: ReturnType<typeof Bun.spawn> | null = null;
let port = 0;
let ids: { waiting: string; stopped: string; mixed: string };
let dir = '';
let root: Root | null = null;
let savedFetch: typeof fetch;
let savedEventSource: unknown;
let writes: unknown[] = [];

function requestServer(path: string, method = 'GET', body?: string): Promise<{ status: number; text: string }> {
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
const list = async () => JSON.parse((await requestServer('/api/inbox/threads?archived=exclude')).text) as { serverSession: string; sections: InboxListSection[] };
const row = (id: string) => document.querySelector<HTMLElement>(`.ib-lbody [data-thread-id="${id}"]`)!;
const order = () => [...document.querySelectorAll('[data-section-id="priority"] [data-thread-id]')].map((el) => el.getAttribute('data-thread-id'));
const toast = () => document.querySelector<HTMLElement>('[data-inbox-toast]');
async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  }
  throw new Error(`timed out waiting for ${what}`);
}
const pointer = (x: number, y: number, buttons = 1) => ({ bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons, clientX: x, clientY: y });
function down(id: string) { act(() => row(id).dispatchEvent(new PointerEvent('pointerdown', pointer(100, 150)))); }
function move(y: number) { act(() => window.dispatchEvent(new PointerEvent('pointermove', pointer(110, y)))); }
function up(y: number) { act(() => window.dispatchEvent(new PointerEvent('pointerup', pointer(110, y, 0)))); }

beforeAll(async () => {
  if (!hasDom) return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'plannotator-inbox-priority-drag-dom-')));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'tailscale'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'bin', 'tailscale'), 0o755);
  child = Bun.spawn(['bun', resolve(import.meta.dir, '../../tests/helpers/inbox-dom-server.ts'), join(dir, 'data'), join(dir, 'projects'), '1'], {
    env: { ...process.env, DOM_TESTS: '0', PLANNOTATOR_DATA_DIR: join(dir, 'data'), HOME: dir, PATH: `${join(dir, 'bin')}:${process.env.PATH}` }, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
  });
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  let line = '';
  while (!line.includes('\n')) { const chunk = await reader.read(); if (chunk.done) throw new Error('Inbox did not start'); line += new TextDecoder().decode(chunk.value); }
  const started = JSON.parse(line.slice(0, line.indexOf('\n'))) as { port: number; worlds: typeof ids[] };
  port = started.port;
  ids = started.worlds[0];
});
afterAll(async () => { if (!hasDom) return; child?.kill(); await child?.exited; rmSync(dir, { recursive: true, force: true }); });
afterEach(() => {
  if (!hasDom) return;
  act(() => root?.unmount()); root = null;
  setThreadDragHitTestForTests(null); resetListGroupsForTests(); writeListView('list'); resetListViewForTests();
  globalThis.fetch = savedFetch; (globalThis as Record<string, unknown>).EventSource = savedEventSource;
  document.body.innerHTML = '';
});

test.skipIf(!hasDom)('Priority row drag writes its new place and Undo restores it; middle still combines and other rows cannot reorder', async () => {
  const { serverSession } = await list();
  for (const id of [ids.waiting, ids.stopped]) expect((await requestServer(`/api/inbox/threads/${id}/priority`, 'POST', JSON.stringify({ serverSession, priority: true }))).status).toBe(200);
  expect((await requestServer(`/api/inbox/threads/${ids.stopped}/priority`, 'POST', JSON.stringify({ serverSession, level: 2 }))).status).toBe(200);
  resetListReads(); savedFetch = globalThis.fetch; savedEventSource = (globalThis as Record<string, unknown>).EventSource;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input); const method = init?.method ?? 'GET';
    if (method === 'POST' && path.endsWith('/priority')) writes.push(JSON.parse(String(init?.body)));
    const answer = await requestServer(path, method, init?.body ? String(init.body) : undefined);
    return new Response(answer.text, { status: answer.status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  (globalThis as Record<string, unknown>).EventSource = class { addEventListener() {} close() {} };
  window.location.hash = '';
  writeListView('grouped');
  const host = document.createElement('div'); document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(<InboxApp />); });
  await until(() => order().length === 2 && !!row(ids.mixed), 'the list');
  expect(order()).toEqual([ids.waiting, ids.stopped]);
  const target = row(ids.stopped);
  target.getBoundingClientRect = () => ({ x: 0, y: 200, left: 0, top: 200, right: 400, bottom: 300, width: 400, height: 100, toJSON() {} });
  setThreadDragHitTestForTests(() => target);
  down(ids.waiting); move(290);
  expect(target.getAttribute('data-priority-insert')).toBe('after');
  expect(document.querySelector('[data-thread-ghost]')?.textContent).toContain('Move after');
  // A Priority row reorders: the top edge's Priority place stays away and does not cover the group's first row.
  expect(document.querySelector('[data-thread-place="priority"]')).toBeNull();
  up(290);
  await until(() => order()[0] === ids.stopped, 'the moved row');
  expect(writes.at(-1)).toMatchObject({ place: { after: ids.stopped } });
  const moved = (await list()).sections.flatMap((s) => s.threads).find((r) => r.thread_id === ids.waiting)!;
  expect(moved.priority).toMatchObject({ level: 2, rank: 1 });
  await until(() => toast()?.textContent?.includes('Moved down in Priority') === true, 'the toast');
  await act(async () => toast()!.querySelector<HTMLElement>('[data-toast-undo]')!.click());
  await until(() => order()[0] === ids.waiting, 'Undo');
  expect((await list()).sections.flatMap((s) => s.threads).find((r) => r.thread_id === ids.waiting)!.priority).toMatchObject({ level: 1, rank: 0 });
  const writesBeforeNoop = writes.length;
  down(ids.waiting); move(210);
  expect(target.getAttribute('data-priority-insert')).toBeNull();
  up(210);
  expect(writes.length).toBe(writesBeforeNoop);
  down(ids.waiting); move(250);
  expect(target.getAttribute('data-priority-insert')).toBeNull();
  expect(target.getAttribute('data-thread-combine')).toBe('arming');
  up(250);
  down(ids.mixed); move(290);
  expect(target.getAttribute('data-priority-insert')).toBeNull();
  up(290);
});
