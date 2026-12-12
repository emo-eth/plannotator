/**
 * The Inbox's lists and menus keep their layout with real-sized data, in a real browser against the compiled binary
 * (the helper is tests/e2e/layout-invariants.ts; its own checks are in layout-invariants.spec.ts). One Inbox with 24
 * projects (long names, deep paths) and a thread in each. Each test opens one surface and measures it: no row
 * squashed below its size, no text clipped or spilling out of its row, no two rows over each other, the list scrolls,
 * and what must be on screen is. At a desktop size (1440x900) and a phone (390x844).
 *
 *  - the project list in the sidebar (the navigation sheet on a phone);
 *  - a project's ⋯ menu;
 *  - a thread row's right-click menu (desktop);
 *  - the `[[` thread picker in a reply, with more matches than fit.
 *
 * Build the binary first (see inbox.spec.ts), then
 * `bunx playwright test -c tests/e2e/playwright.config.ts inbox-layout-invariants.spec.ts`.
 * PNGs land in .local/proof/inbox-layout-invariants/ (under PLANNOTATOR_E2E_PROOF_DIR).
 */
import { expect, test, type Browser, type BrowserContext, type Page } from './inbox-test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SimAgent, scratchProject } from '../../scripts/inbox-sim';
import { NO_BROWSER } from '../helpers/no-browser';
import { inboxScratch, removeInboxScratch } from './inbox-scratch';
import { expectSoundLayout } from './layout-invariants';

const repo = resolve(__dirname, '../..');
const binary = resolve(process.env.PLANNOTATOR_E2E_BINARY ?? join(repo, '.local/plannotator'));
const proofDir = join(resolve(process.env.PLANNOTATOR_E2E_PROOF_DIR ?? join(repo, '.local/proof')), 'inbox-layout-invariants');

/** 24 projects: short names, one 50-character name, and paths deep enough to need an ellipsis. */
const PROJECTS = [
  'billing', 'vibe', 'tau-tardigrade', 'creatordex', 'nightwatch-desk', 'chezmoi', 'byline', 'plannotator-tui',
  'compass', 'groundskeeper', 'prof', 'scene', 'hermes-bot-fleet', 'uptime', 'tuner', 'remuda',
  'linear-in-pit', 'omp-inbox-wake', 'creatorscout', 'litescrape', 'stablesocial', 'smart-home-cli',
  'a-project-with-a-name-long-enough-to-need-a-cut-x', 'zz-last',
];

const SIZES = [
  { name: 'desktop', viewport: { width: 1440, height: 900 }, menuItem: 30, projectRow: 30 },
  { name: 'phone', viewport: { width: 390, height: 844 }, menuItem: 44, projectRow: 44, isMobile: true, hasTouch: true },
] as const;
type Size = (typeof SIZES)[number];

let world: { url: string; threads: string[] };

test.beforeAll(async () => {
  expect(existsSync(binary), `build the binary first: ${binary}`).toBe(true);
  // Not emptied here: a failed test restarts the worker and runs beforeAll again, which would drop the earlier PNGs.
  mkdirSync(proofDir, { recursive: true });
  const root = inboxScratch('plannotator-inbox-layout-invariants-e2e-');
  const env = { PATH: process.env.PATH ?? '', HOME: root, PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9', PLANNOTATOR_DATA_DIR: join(root, 'data'), PLANNOTATOR_BROWSER: NO_BROWSER, PLANNOTATOR_INBOX_CONNECT: '0' };
  const started = spawnSync(binary, ['inbox', '--background'], { env, encoding: 'utf8', timeout: 60_000 });
  expect(started.status, started.stderr).toBe(0);
  const agent = await SimAgent.connect({ binary, env, name: 'Claude Code', host: 'claude-code' });
  const deep = join(root, 'code', 'clients', 'enterprise', 'workspaces', 'long-lived');
  const threads: string[] = [];
  try {
    for (const name of PROJECTS) {
      const sent = await agent.send({ project_path: scratchProject(deep, name), subject: `${name}: the release checklist is ready for review`, thread: `release checklist ${name}`, body: 'Nothing to answer.' });
      threads.push(String(sent.thread_id));
    }
  } finally {
    await agent.close().catch(() => {});
  }
  world = { url: new URL(started.stdout.trim()).origin, threads };
});

test.afterAll(async () => {
  await removeInboxScratch();
});

async function open(browser: Browser, size: Size, hash = ''): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const { name: _name, menuItem: _item, projectRow: _row, ...options } = size;
  const context = await browser.newContext({ ...options, deviceScaleFactor: 2, colorScheme: 'dark', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${world.url}/${hash}`);
  return { context, page, errors };
}

const project = (page: Page, name: string) => page.locator('.ib-projrow', { has: page.locator('.ib-name', { hasText: new RegExp(`^${name}$`) }) });

for (const [n, size] of SIZES.entries()) {
  test(`${size.name}: the project list keeps every row whole, and scrolls`, async ({ browser }) => {
    const { context, page, errors } = await open(browser, size);
    try {
      // A phone shows the projects in the navigation sheet.
      if (size.name === 'phone') await page.locator('[data-sidebar="trigger"]').first().tap();
      await expect(page.locator('.ib-projrow')).toHaveCount(PROJECTS.length);
      await page.screenshot({ path: join(proofDir, `project-list-${size.name}.png`) });
      await expectSoundLayout(page.locator('aside.ib-side'), { rows: '.ib-projrow', scroller: '.ib-sidescroll', minRowHeight: size.projectRow, minRows: PROJECTS.length }, `project list (${size.name})`);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test(`${size.name}: a project's ⋯ menu keeps its items whole`, async ({ browser }) => {
    const { context, page, errors } = await open(browser, size);
    try {
      const row = project(page, 'billing');
      if (size.name === 'phone') await page.locator('[data-sidebar="trigger"]').first().tap();
      else await row.hover();
      await row.locator('.ib-pmore').click();
      const menu = page.locator('[data-project-menu]');
      await expect(menu.getByRole('menuitem').first()).toBeVisible();
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(proofDir, `project-menu-${size.name}.png`) });
      await expectSoundLayout(menu, { rows: '.ib-pmi', minRowHeight: size.menuItem, minRows: 3 }, `project menu (${size.name})`);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test(`${size.name}: the [[ thread picker keeps its rows whole, and scrolls`, async ({ browser }) => {
    const { context, page, errors } = await open(browser, size, `#thread=${world.threads[n]}`);
    try {
      // Each size replies in its own thread: the words typed here are kept as a draft, which opens the box by itself.
      await page.locator('.ib-pfoot').getByRole('button', { name: 'Reply', exact: true }).click();
      const field = page.locator('.ib-rbox textarea').first();
      await field.click();
      await page.keyboard.type('See [[release');
      const picker = page.locator('[data-thread-picker]');
      await expect(picker).toBeVisible();
      await expect(picker.locator('[data-thread-pick]').first()).toBeVisible();
      const count = await picker.locator('[data-thread-pick]').count();
      expect(count).toBeGreaterThan(10);
      await page.screenshot({ path: join(proofDir, `thread-picker-${size.name}.png`) });
      await expectSoundLayout(picker, { rows: '[data-thread-pick]', scroller: '[data-skill-menu-list]', minRowHeight: 28, minRows: 10 }, `thread picker (${size.name})`);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test('desktop: a thread row’s right-click menu keeps its items whole', async ({ browser }) => {
  const { context, page, errors } = await open(browser, SIZES[0]);
  try {
    await page.locator(`.ib-lbody [data-thread-id="${world.threads[0]}"]`).click({ button: 'right' });
    const menu = page.locator('[data-row-menu]');
    await expect(menu.getByRole('menuitem').first()).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(proofDir, 'row-menu-desktop.png') });
    await expectSoundLayout(menu, { rows: '.ib-pmi', minRowHeight: 30, minRows: 3 }, 'row menu (desktop)');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
