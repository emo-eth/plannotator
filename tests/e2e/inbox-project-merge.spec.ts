/**
 * Merge into… (GRO-377), in a real browser against the compiled binary. The project's ⋯ offers it after Rename…,
 * a picker of the other projects, then a confirm that names the thread count. Since the GRO-324 revert
 * (https://github.com/emo-eth/plannotator/pull/11) pairing sets no project, so no cloud agent owns one and the
 * confirm names no owners, even for agents paired with a `project_id`. Confirm is the existing combine. Undo is the toast's. Do not run this
 * spec here: build the binary first (see inbox.spec.ts), then `bun run test:e2e:inbox`.
 *
 * PNGs land in .local/proof/project-merge/ (1440×900 @2x).
 */
import { expect, test, type Browser, type BrowserContext, type Page } from './inbox-test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SimAgent, scratchProject } from '../../scripts/inbox-sim';
import { NO_BROWSER } from '../helpers/no-browser';
import { E2E_LAUNCH_OFF, inboxScratch, rememberInboxOf, removeInboxScratch } from './inbox-scratch';

const repo = resolve(__dirname, '../..');
const binary = resolve(process.env.PLANNOTATOR_E2E_BINARY ?? join(repo, '.local/plannotator'));
const proofDir = join(resolve(process.env.PLANNOTATOR_E2E_PROOF_DIR ?? join(repo, '.local/proof')), 'project-merge');

interface World {
  url: string;
  context: BrowserContext;
  page: Page;
  errors: string[];
  ids: { docs: string; site: string; web: string };
  threads: { site: number };
}

let world: World;

test.describe.configure({ mode: 'serial' });

const row = (page: Page, name: string) => page.locator('.ib-projrow', { has: page.locator('.ib-name', { hasText: new RegExp(`^${name}$`) }) });
const menu = (page: Page) => page.locator('[data-project-menu]');
const dialog = (page: Page) => page.locator('[data-dialog="project-merge"]');
const toast = (page: Page) => page.locator('[data-inbox-toast]');
const get = async (path: string) => (await fetch(`${world.url}${path}`)).json() as Promise<any>;
const session = async (): Promise<string> => (await get('/api/inbox/projects')).serverSession;

async function pair(name: string, projectId: string): Promise<void> {
  const paired = await fetch(`${world.url}/api/inbox/cloud-agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      preset: 'other',
      url: `https://hooks.example.invalid/${name}`,
      key: 'k',
      project_id: projectId,
      serverSession: await session(),
    }),
  });
  expect(paired.status, await paired.text()).toBe(200);
}

test.beforeAll(async ({ browser }: { browser: Browser }) => {
  expect(existsSync(binary), `build the binary first: ${binary}`).toBe(true);
  rmSync(proofDir, { recursive: true, force: true });
  mkdirSync(proofDir, { recursive: true });
  const root = inboxScratch('plannotator-inbox-merge-e2e-');
  const dataDir = join(root, 'data');
  const env = { PATH: process.env.PATH ?? '', HOME: root, PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9', PLANNOTATOR_DATA_DIR: dataDir, PLANNOTATOR_BROWSER: NO_BROWSER, PLANNOTATOR_INBOX_CONNECT: '0' };
  const code = join(root, 'code');
  const docs = scratchProject(code, 'docs');
  const site = scratchProject(code, 'docs-site');
  const web = scratchProject(code, 'web-app');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(E2E_LAUNCH_OFF));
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
  const inDocs = await agent.send({ project_path: docs, subject: 'Release notes drafted', thread: 'release', body: 'The heron release notes are drafted.' });
  const inSite = await agent.send({ project_path: site, subject: 'Landing page copy', thread: 'landing', body: 'The marlin landing copy is ready.' });
  await agent.send({ project_path: site, subject: 'Nav labels', thread: 'nav', body: 'The nav labels are in.' });
  const inWeb = await agent.send({ project_path: web, subject: 'Sign-in page shipped', thread: 'signin', body: 'The sign-in page is live.' });
  await agent.close();
  world = {
    url,
    context,
    page,
    errors,
    ids: { docs: inDocs.project.id, site: inSite.project.id, web: inWeb.project.id },
    threads: { site: 2 },
  };
  await pair('alphabot', world.ids.site);
  await pair('bravobot', world.ids.docs);
  await page.goto(url);
  await expect(row(page, 'docs-site')).toBeVisible();
});

test.afterAll(async () => {
  try {
    if (!world) return;
    await world.context.close();
  } finally {
    await removeInboxScratch();
  }
});

test('Merge into… lists the other projects, names the count, and Undo splits them', async () => {
  const { page, ids } = world;
  await row(page, 'docs-site').locator('.ib-pmore').click();
  await expect(menu(page).getByRole('menuitem')).toHaveText(['Mark all as read', 'Archive all', 'Rename…', 'Merge into…']);
  await page.locator('[data-project-action="merge"]').click();
  await expect(dialog(page)).toBeVisible();
  const offered = await page.locator('[data-project-merge]').evaluateAll((els) => els.map((el) => el.getAttribute('data-project-merge')));
  expect(offered).toEqual(expect.arrayContaining([ids.docs, ids.web]));
  expect(offered).not.toContain(ids.site);
  await page.screenshot({ path: join(proofDir, '01-picker.png') });

  await page.locator('[data-project-merge-cancel]').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page, 'docs-site')).toBeVisible();

  await row(page, 'docs-site').locator('.ib-pmore').click();
  await page.locator('[data-project-action="merge"]').click();
  await page.locator(`[data-project-merge="${ids.docs}"]`).click();
  const listed = (await get('/api/inbox/projects')).projects.find((project: { id: string }) => project.id === ids.site);
  await expect(page.locator('[data-project-merge-confirm]')).toHaveText(`Merge docs-site into docs? docs-site's ${listed.threads} threads move to docs.`);
  await expect(page.locator('[data-owners-read]')).toHaveCount(1);
  // Paired with a project_id, but pairing keeps none (GRO-480): no owner sentence.
  await expect(page.locator('[data-project-merge-owners]')).toHaveCount(0);
  await page.screenshot({ path: join(proofDir, '02-confirm.png') });

  await page.locator('[data-project-merge-go]').click();
  await expect(toast(page)).toContainText('Combined into docs');
  await expect(row(page, 'docs-site')).toHaveCount(0);
  await expect(dialog(page)).toHaveCount(0);

  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect(row(page, 'docs-site')).toBeVisible();
  await expect(row(page, 'docs')).toBeVisible();
  expect(world.errors).toEqual([]);
});

test('a project with no owner is not given one', async () => {
  const { page, ids } = world;
  await row(page, 'web-app').locator('.ib-pmore').click();
  await page.locator('[data-project-action="merge"]').click();
  await page.locator(`[data-project-merge="${ids.docs}"]`).click();
  await expect(page.locator('[data-owners-read]')).toHaveCount(1);
  await expect(page.locator('[data-project-merge-owners]')).toHaveCount(0);
  await expect(page.locator('[data-project-merge-confirm]')).toHaveText("Merge web-app into docs? web-app's 1 thread moves to docs.");
  await page.locator('[data-project-merge-cancel]').click();
  await expect(dialog(page)).toHaveCount(0);
  expect(world.errors).toEqual([]);
});
