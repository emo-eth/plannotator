/**
 * Move to project… (GRO-376), in a real browser against the compiled binary. One Inbox, three projects, one
 * thread in docs. The row menu's item opens the dialog; docs is not offered; Enter moves the thread; the
 * toast's Undo moves it back. The thread's ⋯ opens the same dialog. Not run from this change.
 *
 * Build the binary first (see inbox.spec.ts), then `bun run test:e2e:inbox`.
 */
import { expect, test, type Browser, type BrowserContext, type Page } from './inbox-test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { SimAgent, scratchProject } from '../../scripts/inbox-sim';
import { NO_BROWSER } from '../helpers/no-browser';
import { E2E_LAUNCH_OFF, inboxScratch, rememberInboxOf, removeInboxScratch } from './inbox-scratch';

const repo = resolve(__dirname, '../..');
const binary = resolve(process.env.PLANNOTATOR_E2E_BINARY ?? join(repo, '.local/plannotator'));
const proofDir = join(resolve(process.env.PLANNOTATOR_E2E_PROOF_DIR ?? join(repo, '.local/proof')), 'thread-move');

interface World {
  url: string;
  agent: SimAgent;
  context: BrowserContext;
  page: Page;
  errors: string[];
  docsId: string;
  threadId: string;
}

let world: World;

test.describe.configure({ mode: 'serial' });

const rowButton = (page: Page, id: string) => page.locator(`.ib-lbody [data-thread-id="${id}"]`);
const dialog = (page: Page) => page.locator('dialog[data-dialog="thread-move"]');
const live = (page: Page) => page.locator('[data-inbox-live]');
const get = async (path: string) => (await fetch(`${world.url}${path}`)).json() as Promise<{ sections: { threads: { thread_id: string; project: { id: string; name: string } }[] }[] }>;

const listedIn = async (id: string): Promise<string | undefined> =>
  (await get('/api/inbox/threads')).sections.flatMap((section) => section.threads).find((found) => found.thread_id === id)?.project.name;

test.beforeAll(async ({ browser }: { browser: Browser }) => {
  expect(existsSync(binary), `build the binary first: ${binary}`).toBe(true);
  rmSync(proofDir, { recursive: true, force: true });
  mkdirSync(proofDir, { recursive: true });
  const root = inboxScratch('plannotator-inbox-thread-move-e2e-');
  const dataDir = join(root, 'data');
  const env = { PATH: process.env.PATH ?? '', HOME: root, PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9', PLANNOTATOR_DATA_DIR: dataDir, PLANNOTATOR_BROWSER: NO_BROWSER, PLANNOTATOR_INBOX_CONNECT: '0' };
  const code = join(root, 'code');
  const docs = scratchProject(code, 'docs');
  const site = scratchProject(code, 'docs-site');
  const web = scratchProject(code, 'web-app');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ ...E2E_LAUNCH_OFF }));
  const started = spawnSync(binary, ['inbox', '--background'], { env, encoding: 'utf8', timeout: 60_000 });
  expect(started.status, started.stderr).toBe(0);
  rememberInboxOf(dataDir);
  const url = new URL(started.stdout.trim()).origin;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
  await context.addCookies([{ name: 'plannotator-theme', value: 'light', url }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const agent = await SimAgent.connect({ binary, env, name: 'Claude Code', host: 'claude-code' });
  const inDocs = await agent.send({ project_path: docs, subject: 'The index', thread: 'index', body: 'Which index?' });
  await agent.send({ project_path: site, subject: 'The site', thread: 'site', body: 'The site copy is ready.' });
  await agent.send({ project_path: web, subject: 'The app', thread: 'app', body: 'The app is ready.' });
  world = { url, agent, context, page, errors, docsId: inDocs.project.id as string, threadId: inDocs.thread_id as string };
});

test.afterAll(async () => {
  try {
    if (!world) return;
    await world.agent.close().catch(() => {});
    await world.context.close();
  } finally {
    await removeInboxScratch();
  }
});

test('Move to project… lists the other projects, Enter moves, Undo moves back', async () => {
  const { page, threadId } = world;
  await page.goto(world.url);
  const button = rowButton(page, threadId);
  await expect(button).toBeVisible();
  await button.click({ button: 'right' });
  const menu = page.locator('[data-row-menu]');
  await expect(menu).toBeVisible();
  const labels = await menu.getByRole('menuitem').allTextContents();
  expect(labels.indexOf('Move to project…')).toBe(labels.indexOf('Rename thread…') + 1);
  await menu.getByRole('menuitem', { name: 'Move to project…' }).click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).locator('[data-thread-move-filter]')).toBeFocused();
  await expect(dialog(page).locator('[data-thread-move-option]')).toHaveCount(2);
  expect((await dialog(page).locator('.ib-tmv-name').allTextContents()).sort()).toEqual(['docs-site', 'web-app']);
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  expect(await listedIn(threadId)).toBe('docs');
  await button.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Move to project…' }).click();
  await dialog(page).locator('[data-thread-move-filter]').fill('web');
  await expect(dialog(page).locator('[data-thread-move-option]')).toHaveCount(1);
  await expect(dialog(page).locator('[data-thread-move-option]')).toContainText('web-app');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-inbox-toast]')).toContainText('Moved to web-app');
  await expect.poll(() => listedIn(threadId)).toBe('web-app');
  await page.locator('[data-toast-undo]').click();
  await expect(live(page)).toHaveText('Move undone.');
  await expect.poll(() => listedIn(threadId)).toBe('docs');
  expect(world.errors).toEqual([]);
});

test('the thread ⋯ opens the same dialog, and Escape leaves the thread', async () => {
  const { page, threadId, docsId } = world;
  await page.goto(`${world.url}#thread=${threadId}`);
  await page.locator('[data-thread-more]').click();
  await page.locator('[data-thread-menu]').getByRole('menuitem', { name: 'Move to project…' }).click();
  await expect(dialog(page)).toBeVisible();
  expect((await dialog(page).locator('.ib-tmv-name').allTextContents()).sort()).toEqual(['docs-site', 'web-app']);
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  expect(await listedIn(threadId)).toBe('docs');
  expect((await get('/api/inbox/threads')).sections.flatMap((section) => section.threads).find((found) => found.thread_id === threadId)?.project.id).toBe(docsId);
  expect(world.errors).toEqual([]);
});
