/**
 * Screenshot baselines of three fork Inbox surfaces (GRO-498 follow-up), on top of the geometry checks in
 * inbox-fork-layout.spec.ts: those catch a squashed, clipped or overlapping row; these catch any other visible change
 * (a colour, a gap, a font, a lost border). Desktop 1440x900, dark, in Chromium:
 *
 *  - Move to project… with 24 projects (the GRO-498 fix: every row whole, the list scrolls);
 *  - a thread with its Open action items dock (GRO-508) above the composer;
 *  - the list on its Needs you tab (GRO-509).
 *
 * Pixels depend on the fonts and the rasterizer, so the PNGs (inbox-fork-baselines.spec.ts-snapshots/*-linux.png) are
 * made and compared only in the pinned Playwright image (mcr.microsoft.com/playwright:v<@playwright/test>-noble, as
 * CI's e2e jobs use; scripts/ci-e2e-in-image.sh). On another platform the tests skip. To pin the fonts the page gets
 * Inter and Geist Mono from apps/marketing/public/fonts as its sans and mono faces; the Chromium flags are the parity
 * harness's (no GPU, sRGB, no LCD text). Volatile text is fixed before the capture: the scratch folder's path becomes
 * /scratch, the Inbox's port PORT and clock times 12:00; relative times ("now", "1m") are masked.
 *
 * Build the binary first (see inbox.spec.ts), then `bun run test:e2e:layout` in the image. A change that means to move
 * pixels updates the PNGs in the image:
 * `bunx playwright test -c tests/e2e/playwright.config.ts inbox-fork-baselines.spec.ts --project chromium --update-snapshots`.
 */
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from './inbox-test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SimAgent, scratchProject } from '../../scripts/inbox-sim';
import { NO_BROWSER } from '../helpers/no-browser';
import { inboxScratch, rememberInboxOf, removeInboxScratch } from './inbox-scratch';

const repo = resolve(__dirname, '../..');
const binary = resolve(process.env.PLANNOTATOR_E2E_BINARY ?? join(repo, '.local/plannotator'));

/** The baselines are Linux PNGs from the pinned image; elsewhere the fonts and raster differ. */
test.skip(process.platform !== 'linux', 'screenshot baselines are made and compared in the pinned Playwright image (Linux)');

/** The parity harness's flags for repeatable pixels (inbox-thread-parity.config.ts). */
test.use({
  launchOptions: { args: ['--use-mock-keychain', '--password-store=basic', '--font-render-hinting=none', '--disable-gpu', '--force-color-profile=srgb', '--disable-lcd-text', '--disable-partial-raster', '--disable-skia-runtime-opts'] },
});

const PROJECTS = [
  'saddle', 'vibe', 'tau-tardigrade', 'creatordex', 'nightwatch-desk', 'chezmoi', 'byline', 'plannotator-tui',
  'compass', 'groundskeeper', 'prof', 'scene', 'hermes-bot-fleet', 'uptime', 'tuner', 'remuda',
  'linear-in-pit', 'omp-inbox-wake', 'creatorscout', 'litescrape', 'stablesocial', 'smart-home-cli',
  'a-project-with-a-name-long-enough-to-need-a-cut-x', 'zz-last',
];

const question = (prompt: string, extra?: string) => [':::question', prompt, '', ...(extra ? [extra, ''] : []), '- [ ] Yes', '- [ ] No', ':::'].join('\n');

const fonts = join(repo, 'apps/marketing/public/fonts');
/** Inter and Geist Mono as the page's only sans and mono faces, so no system font reaches the pixels. */
const FONT_CSS = `
@font-face { font-family: "Baseline Sans"; src: url(data:font/woff2;base64,${readFileSync(join(fonts, 'inter-variable/inter-latin-wght-normal.woff2')).toString('base64')}) format("woff2"); font-weight: 100 900; font-display: block; }
@font-face { font-family: "Baseline Mono"; src: url(data:font/woff2;base64,${readFileSync(join(fonts, 'geist-mono/geist-mono-latin-wght-normal.woff2')).toString('base64')}) format("woff2"); font-weight: 100 900; font-display: block; }
:root, body, .pn-inbox { --font-sans: "Baseline Sans", sans-serif !important; --font-mono: "Baseline Mono", monospace !important; }
`;

let world: { url: string; root: string; move: string; dock: string };

test.beforeAll(async ({ browser }: { browser: Browser }) => {
  expect(existsSync(binary), `build the binary first: ${binary}`).toBe(true);
  const root = inboxScratch('plannotator-inbox-fork-baselines-e2e-');
  const dataDir = join(root, 'data');
  const env = { PATH: process.env.PATH ?? '', HOME: root, TZ: 'UTC', PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9', PLANNOTATOR_DATA_DIR: dataDir, PLANNOTATOR_BROWSER: NO_BROWSER, PLANNOTATOR_INBOX_CONNECT: '0' };
  const started = spawnSync(binary, ['inbox', '--background'], { env, encoding: 'utf8', timeout: 60_000 });
  expect(started.status, started.stderr).toBe(0);
  rememberInboxOf(dataDir);
  const agent = await SimAgent.connect({ binary, env, name: 'Claude Code', host: 'claude-code' });
  const deep = join(root, 'code', 'clients', 'studio', 'workspaces', 'long-lived');
  const ids: Record<string, string> = {};
  try {
    // One news thread per project (working: not on Needs you), oldest first, so Move to project lists all 24.
    for (const [i, name] of PROJECTS.entries()) {
      const sent = await agent.send({ project_path: scratchProject(deep, name), subject: `${name}: the release checklist is ready for review`, thread: `p${i}`, body: 'The nightly build is green. Nothing to answer.' });
      ids[`p${i}`] = String(sent.thread_id);
      await sleep(25);
    }
    // Threads that need the person, in a fixed order: the Needs you tab and the dock's thread.
    const billing = scratchProject(deep, 'saddle');
    for (const [key, subject, body] of [
      ['stopped', 'Retry worker', `The draft is ready.\n\n${question('Retry on a 409?', 'Stopped: the retry worker cannot ship without this.')}`],
      ['holds', 'Install page', `The draft is ready.\n\n${question('Detect the installed agents, or ask?', 'Holds up: the install page; the agent table.')}`],
      ['plain', 'Docs search', `The draft is ready.\n\n${question('Which search index should the docs use?')}`],
    ] as const) {
      const sent = await agent.send({ project_path: billing, subject, thread: key, body });
      ids[key] = String(sent.thread_id);
      await sleep(25);
    }
    // The dock's thread: context first, then three open questions, one with a prompt long enough to need an ellipsis.
    const dock = await agent.send({ project_path: billing, subject: 'Release cutover', thread: 'dock', body: Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of the context.`).join('\n\n') });
    ids.dock = String(dock.thread_id);
    await agent.send({
      project_path: billing,
      thread: 'dock',
      body: ['Three calls before the cutover.', question('Ship it?'), question('Keep the old endpoint for a week?'), question('Should the nightly release job keep publishing the long-lived preview builds to the staging bucket after the cutover?')].join('\n\n'),
    });
  } finally {
    await agent.close().catch(() => {});
  }
  world = { url: new URL(started.stdout.trim()).origin, root, move: ids.p0!, dock: ids.dock! };
  // Opening a thread marks it read, which changes its row (weight, the "New since you looked" count). Both threads the
  // tests open are read here, so every capture sees the same state whatever ran before it (a failed test restarts the
  // worker, and with it this Inbox).
  const { context, page } = await open(browser, `#thread=${world.move}`);
  try {
    await expect(page.locator('[data-reply-button]')).toBeVisible();
    await page.goto(`${world.url}/#thread=${world.dock}`);
    await expect(page.locator('[data-action-items-dock]')).toBeVisible();
    // Back on the list: the 24 news threads less the one read (the dock's thread is in Needs you). Each reload reads
    // the Inbox again, so the poll ends once the read has landed.
    const band = page.locator('.ib-lbody .ib-group', { hasText: 'New since you looked' }).locator('.ib-band');
    await expect.poll(async () => {
      await page.goto(`${world.url}/`);
      return (await band.textContent())?.trim();
    }).toBe('New since you looked 23');
  } finally {
    await context.close();
  }
});

test.afterAll(async () => {
  await removeInboxScratch();
});

async function open(browser: Browser, hash: string, tab: 'all' | 'action' = 'all'): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark', reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' });
  await context.addCookies([{ name: 'plannotator-inbox-lifecycle-tab', value: tab, url: world.url }]);
  // Headless Chromium reports notifications as denied (grantPermissions did not hold on CI), and the list then shows
  // a "Chrome blocks notifications" banner (askKind in packages/inbox/notify.ts), in some captures and not others.
  // Reported as granted, the list draws no banner.
  await context.addInitScript(() => {
    if ('Notification' in window) Object.defineProperty(Notification, 'permission', { get: () => 'granted', configurable: true });
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${world.url}/${hash}`);
  await page.addStyleTag({ content: FONT_CSS });
  return { context, page, errors };
}

/** Fix the volatile words (the scratch path, clock times), wait for fonts and two frames, then compare. */
async function expectBaseline(page: Page, name: string, mask: Locator[] = []): Promise<void> {
  await page.evaluate(async (root) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      node.nodeValue = node.nodeValue!.split(root).join('/scratch').replace(/\b(localhost|127\.0\.0\.1):\d+/g, 'localhost:PORT').replace(/\b\d{1,2}:\d{2}(\s?[AP]M)\b/g, '12:00$1');
    }
    for (const el of document.querySelectorAll('[title]')) el.removeAttribute('title');
    await document.fonts.ready;
    const frames = Promise.withResolvers<number>();
    requestAnimationFrame(() => requestAnimationFrame(frames.resolve));
    await frames.promise;
  }, world.root);
  await expect(page).toHaveScreenshot(name, { animations: 'disabled', caret: 'hide', scale: 'css', mask: [page.locator('[data-relative-time]'), ...mask], maxDiffPixels: 0 });
}

test('desktop: Move to project… with 24 projects matches its baseline', async ({ browser }) => {
  const { context, page, errors } = await open(browser, `#thread=${world.move}`);
  try {
    await page.locator('[data-thread-more]').first().click();
    await page.locator('[data-thread-menu]').getByRole('menuitem', { name: 'Move to project…' }).click();
    const dialog = page.locator('dialog[data-dialog="thread-move"]');
    await expect(dialog.locator('[data-thread-move-option]')).toHaveCount(PROJECTS.length - 1);
    await expectBaseline(page, 'move-to-project.png');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('desktop: a thread with its action items dock matches its baseline', async ({ browser }) => {
  const { context, page, errors } = await open(browser, `#thread=${world.dock}`);
  try {
    await expect(page.locator('[data-reply-button]')).toBeVisible();
    await expect(page.locator('[data-action-items-dock] [data-action-item]')).toHaveCount(3);
    await expectBaseline(page, 'thread-action-items-dock.png');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('desktop: the Needs you tab matches its baseline', async ({ browser }) => {
  const { context, page, errors } = await open(browser, '', 'action');
  try {
    await expect(page.locator('[data-lifecycle-tabs] [data-lifecycle-tab="action"]')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.ib-lbody .ib-group[data-section-id="needs"] [data-thread-id]')).toHaveCount(4);
    await expectBaseline(page, 'needs-you-tab.png');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
