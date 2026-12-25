/**
 * The fork's Inbox surfaces keep their layout with real-sized data (GRO-498), in a real browser against the compiled
 * binary. One Inbox with 24 projects (long names, deep paths) and threads in Priority at each level. Each test opens
 * one surface and checks its geometry with tests/e2e/layout-invariants.ts: no row squashed below its size, no text
 * clipped or spilling out of its row, no two rows over each other, the list scrolls, and the dialog's buttons are on
 * screen. At a desktop size (1440x900) and a phone (390x844).
 *
 *  - Move to project… (GRO-376): the bug this spec was written for. Its rows had `min-height: 36px` in a
 *    `max-height` flex column, so the browser shrank all of them to 36px and cut each name and path in half.
 *  - Merge into… (GRO-377): the picker of the other projects.
 *  - Priority (GRO-244): the Priority group's rows with their level chips, and the row menu's levels.
 *
 * Build the binary first (see inbox.spec.ts), then
 * `bunx playwright test -c tests/e2e/playwright.config.ts inbox-fork-layout.spec.ts`.
 * PNGs land in .local/proof/fork-layout/.
 */
import { expect, test, type Browser, type BrowserContext, type Page } from './inbox-test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SimAgent, scratchProject } from '../../scripts/inbox-sim';
import { InboxStore } from '../../packages/shared/inbox/store';
import { NO_BROWSER } from '../helpers/no-browser';
import { inboxScratch, rememberInboxOf, removeInboxScratch } from './inbox-scratch';
import { expectSoundLayout } from './layout-invariants';

const repo = resolve(__dirname, '../..');
const binary = resolve(process.env.PLANNOTATOR_E2E_BINARY ?? join(repo, '.local/plannotator'));
const proofDir = join(resolve(process.env.PLANNOTATOR_E2E_PROOF_DIR ?? join(repo, '.local/proof')), 'fork-layout');

/** 24 projects: short names, one 50-character name, and paths deep enough to need an ellipsis. */
const PROJECTS = [
  'saddle', 'vibe', 'tau-tardigrade', 'creatordex', 'nightwatch-desk', 'chezmoi', 'byline', 'plannotator-tui',
  'compass', 'groundskeeper', 'prof', 'scene', 'hermes-bot-fleet', 'uptime', 'tuner', 'remuda',
  'linear-in-pit', 'omp-inbox-wake', 'creatorscout', 'litescrape', 'stablesocial', 'smart-home-cli',
  'a-project-with-a-name-long-enough-to-need-a-cut-x', 'zz-last',
];

const SIZES = [
  { name: 'desktop', viewport: { width: 1440, height: 900 }, minRowHeight: 36 },
  { name: 'phone', viewport: { width: 390, height: 844 }, minRowHeight: 44, isMobile: true, hasTouch: true },
] as const;

let world: { url: string; first: string; threads: string[] };

test.beforeAll(async () => {
  expect(existsSync(binary), `build the binary first: ${binary}`).toBe(true);
  // Not emptied here: a failed test restarts the worker and runs beforeAll again, which would drop the earlier PNGs.
  mkdirSync(proofDir, { recursive: true });
  const root = inboxScratch('plannotator-inbox-fork-layout-e2e-');
  const dataDir = join(root, 'data');
  const env = { PATH: process.env.PATH ?? '', HOME: root, PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9', PLANNOTATOR_DATA_DIR: dataDir, PLANNOTATOR_BROWSER: NO_BROWSER, PLANNOTATOR_INBOX_CONNECT: '0' };
  const deep = join(root, 'code', 'clients', 'studio', 'workspaces', 'long-lived');
  const old = new Date(Date.now() - 3 * 86_400_000);
  const store = InboxStore.open(dataDir, { now: () => old });
  const project = store.ensureProject({ root: scratchProject(deep, 'saddle'), name: 'saddle' });
  for (const [subject, hint] of [['Payment retries', 'Stopped: choosing a retry policy'], ['Login screen', 'Holds up: the sign-in change'], ['Documentation', ''], ['Inactive build', null]] as const) {
    const body = hint === null ? 'No new updates.' : [':::question', 'Keep the current version?', hint, '', '- [ ] Yes', '- [ ] No', ':::'].join('\n');
    store.sendMessage({ project_id: project.id, author: { kind: 'agent', host: 'pi', session: 'ses_' + subject.replaceAll(' ', '_'), name: 'Pi' }, subject, thread: null, body });
  }
  const started = spawnSync(binary, ['inbox', '--background'], { env, encoding: 'utf8', timeout: 60_000 });
  expect(started.status, started.stderr).toBe(0);
  rememberInboxOf(dataDir);
  const agent = await SimAgent.connect({ binary, env, name: 'Claude Code', host: 'claude-code' });
  const threads: string[] = [];
  try {
    for (const [i, name] of PROJECTS.entries()) {
      const sent = await agent.send({
        project_path: scratchProject(deep, name),
        subject: `${name}: the release checklist is ready for review`,
        thread: `t${i}`,
        body: 'Nothing to answer.',
        // Four threads in Priority, one at each level, so the row menu offers the levels.
        ...(i < 4 ? { priority: i } : {}),
      } as Parameters<SimAgent['send']>[0]);
      threads.push(String(sent.thread_id));
    }
  } finally {
    await agent.close().catch(() => {});
  }
  world = { url: new URL(started.stdout.trim()).origin, first: threads[0]!, threads };
});

test.afterAll(async () => {
  await removeInboxScratch();
});

async function open(browser: Browser, size: (typeof SIZES)[number], hash = `#thread=${world.first}`): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const { name: _, minRowHeight: __, ...options } = size;
  const context = await browser.newContext({ ...options, deviceScaleFactor: 2, colorScheme: 'dark', reducedMotion: 'reduce' });
  await context.addCookies([{ name: 'plannotator-inbox-list-view', value: 'grouped', url: world.url }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${world.url}/${hash}`);
  return { context, page, errors };
}

for (const size of SIZES) {
  test(`${size.name}: attention and work groups share one list, even with an old tab preference`, async ({ browser }) => {
    const { context, page, errors } = await open(browser, size, '');
    try {
      await context.addCookies([{ name: 'plannotator-inbox-lifecycle-tab', value: 'finished', url: world.url }]);
      await page.reload();
      const list = page.locator('.ib-lbody');
      await expect(list.locator('.ib-group .ib-band')).toHaveText([/Priority\s*4/, /Stopped on you\s*1/, /Holding up work\s*1/, /Waiting on you\s*1/, /Working\s*20/, /Stalled\s*1/]);
      await expect(page.locator('[data-lifecycle-tabs]')).toHaveCount(0);
      await expect(list.locator('[data-section-id="stalled"] [data-thread-id]')).toContainText('Inactive build');
      // The list draws the rows on screen and a little past them: the headers hold the counts, and no row is in two groups.
      const ids = await list.locator('[data-thread-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-thread-id')));
      expect(ids.length).toBeGreaterThan(8);
      expect(new Set(ids).size).toBe(ids.length);
      await page.screenshot({ path: join(proofDir, `groups-${size.name}.png`) });
      await list.locator('[data-section-id="working"] .ib-band').click();
      await expect(list.locator('[data-section-id="working"] [data-thread-id]')).toHaveCount(0);
      await expect(list.locator('[data-section-id="stalled"] [data-thread-id]')).toBeVisible();
      await page.screenshot({ path: join(proofDir, `stalled-${size.name}.png`) });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test(`${size.name}: Move to project… keeps every project row whole, and the list scrolls`, async ({ browser }) => {
    const { context, page, errors } = await open(browser, size);
    try {
      await page.locator('[data-thread-more]').first().click();
      await page.locator('[data-thread-menu]').getByRole('menuitem', { name: 'Move to project…' }).click();
      const dialog = page.locator('dialog[data-dialog="thread-move"]');
      await expect(dialog.locator('[data-thread-move-option]')).toHaveCount(PROJECTS.length - 1);
      const layout = { rows: '[data-thread-move-option]', scroller: '[data-thread-move-list]', minRowHeight: size.minRowHeight, mustShow: ['h2', '[data-thread-move-filter]', '[data-thread-move-cancel]'], minRows: 20 };
      await page.screenshot({ path: join(proofDir, `move-to-project-${size.name}.png`) });
      await expectSoundLayout(dialog, layout, `Move to project (${size.name}, top)`);
      // The end of the list, reached with the keys: the last row is whole and scrolled into view.
      await page.keyboard.press('ArrowUp');
      await expect(dialog.locator('[data-thread-move-option]').last()).toHaveAttribute('aria-selected', 'true');
      await expect(dialog.locator('[data-thread-move-option]').last()).toBeInViewport({ ratio: 1 });
      await expectSoundLayout(dialog, layout, `Move to project (${size.name}, end)`);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test(`${size.name}: Merge into… keeps every project row whole, and Cancel on screen`, async ({ browser }) => {
    const { context, page, errors } = await open(browser, size, '');
    try {
      const project = page.locator('.ib-projrow', { has: page.locator('.ib-name', { hasText: /^saddle$/ }) });
      // A phone shows the projects in the navigation sheet, with ⋯ always shown.
      if (size.name === 'phone') await page.locator('[data-sidebar="trigger"]').first().click();
      else await project.hover();
      await project.locator('.ib-pmore').click();
      await page.locator('[data-project-action="merge"]').click();
      const dialog = page.locator('[data-dialog="project-merge"]');
      await expect(dialog.locator('[data-project-merge]')).toHaveCount(PROJECTS.length - 1);
      const layout = { rows: '[data-project-merge]', scroller: '[data-project-merge-list]', minRowHeight: size.name === 'phone' ? 44 : 32, mustShow: ['h2', '[data-project-merge-cancel]'], minRows: 20 };
      await page.screenshot({ path: join(proofDir, `merge-into-${size.name}.png`) });
      await expectSoundLayout(dialog, layout, `Merge into (${size.name})`);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test('desktop: the Priority group keeps its rows whole, each with its level chip', async ({ browser }) => {
  const { context, page, errors } = await open(browser, SIZES[0]);
  try {
    const group = page.locator('.ib-lbody .ib-group[data-section-id="priority"]');
    await expect(group.locator('[data-thread-id] [data-priority-level]')).toHaveCount(4);
    await expectSoundLayout(group, { rows: '[data-thread-id]', minRowHeight: 30, minRows: 4 }, 'Priority group rows');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('desktop: the Priority level menu keeps its items whole', async ({ browser }) => {
  const { context, page, errors } = await open(browser, SIZES[0]);
  try {
    const row = page.locator(`.ib-lbody [data-thread-id="${world.first}"]`);
    await row.click({ button: 'right' });
    const menu = page.locator('[data-row-menu]');
    await menu.locator('[data-priority-level-item]').click();
    await expect(menu.locator('[data-priority-level-choice]')).toHaveCount(4);
    await page.screenshot({ path: join(proofDir, 'priority-level-menu.png') });
    await expectSoundLayout(menu, { rows: '.ib-pmi', minRowHeight: 30, minRows: 5 }, 'Priority level menu');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
