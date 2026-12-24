/**
 * The thread's Open action items dock (GRO-508), in a real browser against the compiled binary. Threads with 0, 1,
 * 5 and 15 open `:::question` cards spread over several messages. Each test checks the dock's geometry with
 * tests/e2e/layout-invariants.ts (rows whole, the list scrolls, nothing clipped) and that it stays above the
 * composer's buttons, at a desktop size (1280x800) and a phone (390x844). Jump lands on the card and rings it; a pick
 * takes the row away, and the last pick takes the dock away.
 *
 * Build the binary first (see inbox.spec.ts), then
 * `bunx playwright test -c tests/e2e/playwright.config.ts inbox-action-items-dock.spec.ts --project chromium`.
 * PNGs land in .local/proof/action-items-dock/.
 */
import { expect, test, type Browser, type BrowserContext, type Page } from './inbox-test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SimAgent, scratchProject } from '../../scripts/inbox-sim';
import { NO_BROWSER } from '../helpers/no-browser';
import { inboxScratch, rememberInboxOf, removeInboxScratch } from './inbox-scratch';
import { expectSoundLayout } from './layout-invariants';

const repo = resolve(__dirname, '../..');
const binary = resolve(process.env.PLANNOTATOR_E2E_BINARY ?? join(repo, '.local/plannotator'));
const proofDir = join(resolve(process.env.PLANNOTATOR_E2E_PROOF_DIR ?? join(repo, '.local/proof')), 'action-items-dock');

const SIZES = [
  { name: 'desktop', viewport: { width: 1280, height: 800 }, minRowHeight: 30 },
  { name: 'phone', viewport: { width: 390, height: 844 }, minRowHeight: 44, isMobile: true, hasTouch: true },
] as const;

/** Open questions per thread; 15 come in three messages of five, so the dock gathers them across messages. */
const COUNTS = [0, 1, 5, 15] as const;
/** The jump test answers its questions, so each size gets its own thread of 5 (the layout tests keep theirs open). */
const JUMP = { desktop: 'jump-desktop', phone: 'jump-phone' } as const;
const PER_MESSAGE = 5;

const prompt = (n: number) =>
  n % 4 === 3
    ? `Question ${n}: should the nightly release job keep publishing the long-lived preview builds to the staging bucket after the cutover?`
    : `Question ${n}: ship it?`;
const block = (n: number) => [':::question', prompt(n), '', '- [ ] Yes', '- [ ] No', ':::'].join('\n');

let world: { url: string; threads: Record<string, string> };

test.beforeAll(async () => {
  expect(existsSync(binary), `build the binary first: ${binary}`).toBe(true);
  mkdirSync(proofDir, { recursive: true });
  const root = inboxScratch('plannotator-inbox-action-items-dock-e2e-');
  const dataDir = join(root, 'data');
  const env = { PATH: process.env.PATH ?? '', HOME: root, PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9', PLANNOTATOR_DATA_DIR: dataDir, PLANNOTATOR_BROWSER: NO_BROWSER, PLANNOTATOR_INBOX_CONNECT: '0' };
  const started = spawnSync(binary, ['inbox', '--background'], { env, encoding: 'utf8', timeout: 60_000 });
  expect(started.status, started.stderr).toBe(0);
  rememberInboxOf(dataDir);
  const agent = await SimAgent.connect({ binary, env, name: 'Claude Code', host: 'claude-code' });
  const project = scratchProject(join(root, 'code'), 'dock');
  const threads: Record<string, string> = {};
  try {
    for (const [name, count] of [...COUNTS.map((c) => [String(c), c] as const), [JUMP.desktop, 5] as const, [JUMP.phone, 5] as const]) {
      let n = 1;
      // A message with nothing to answer first, so the dock lists the questions of later messages.
      const sent = await agent.send({ project_path: project, subject: `${count} open questions`, thread: `q${name}`, body: Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the context.`).join('\n\n') });
      threads[name] = String(sent.thread_id);
      while (n <= count) {
        const blocks: string[] = [];
        for (let i = 0; i < PER_MESSAGE && n <= count; i += 1, n += 1) blocks.push(block(n));
        await agent.send({ project_path: project, thread: `q${name}`, body: `Some questions.\n\n${blocks.join('\n\n')}` });
      }
    }
  } finally {
    await agent.close().catch(() => {});
  }
  world = { url: new URL(started.stdout.trim()).origin, threads };
});

test.afterAll(async () => {
  await removeInboxScratch();
});

async function open(browser: Browser, size: (typeof SIZES)[number], thread: string): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const { name: _, minRowHeight: __, ...options } = size;
  const context = await browser.newContext({ ...options, deviceScaleFactor: 2, colorScheme: 'dark', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${world.url}/#thread=${world.threads[thread]}`);
  await expect(page.locator('[data-reply-button]')).toBeVisible();
  return { context, page, errors };
}

/**
 * The dock sits wholly above the foot's buttons (no overlap with the composer), stays bounded (at most a third of
 * the window, however many items), and the thread above it keeps at least a third of the window to read in.
 */
async function expectAboveComposer(page: Page) {
  const dock = await page.locator('[data-action-items-dock]').boundingBox();
  const buttons = await page.locator('[data-foot-buttons]').boundingBox();
  const body = await page.locator('.ib-pbody').first().boundingBox();
  const height = page.viewportSize()!.height;
  expect(dock && buttons && body, 'dock, thread body and foot buttons drawn').toBeTruthy();
  expect(dock!.y + dock!.height).toBeLessThanOrEqual(buttons!.y + 0.5);
  expect(dock!.height, 'dock height').toBeLessThanOrEqual(height / 3);
  expect(body!.height, 'thread body height').toBeGreaterThanOrEqual(height / 3);
}

for (const size of SIZES) {
  test(`${size.name}: no open question, no dock`, async ({ browser }) => {
    const { context, page, errors } = await open(browser, size, '0');
    try {
      await expect(page.locator('[data-action-items-dock]')).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  for (const count of COUNTS.filter((c) => c > 0)) {
    test(`${size.name}: ${count} open question${count === 1 ? '' : 's'} keep every row whole above the composer`, async ({ browser }) => {
      const { context, page, errors } = await open(browser, size, String(count));
      try {
        const dock = page.locator('[data-action-items-dock]');
        await expect(dock.locator('[data-action-item]')).toHaveCount(count);
        await expect(dock.locator('h3')).toContainText(String(count));
        await page.screenshot({ path: join(proofDir, `dock-${count}-${size.name}.png`) });
        if (size.name === 'desktop' && count === 5) {
          const cutPrompt = dock.locator('.ib-aidock-p', { hasText: 'Question 3:' });
          await cutPrompt.hover();
          const tip = page.locator('[data-side].bg-popover');
          await expect(tip).toHaveText(prompt(3), { timeout: 1_000 });
          await page.screenshot({ path: join(proofDir, 'dock-prompt-tooltip-desktop.png') });
          await page.mouse.move(700, 780);
        }
        const layout = { rows: '[data-action-item]', scroller: '[data-action-items-list]', minRowHeight: size.minRowHeight, mustShow: ['h3'], minRows: count };
        await expectSoundLayout(dock, layout, `Action items dock (${count}, ${size.name}, top)`);
        await expectAboveComposer(page);
        // The last row, scrolled to inside the list, is whole too.
        await dock.locator('[data-action-item]').last().scrollIntoViewIfNeeded();
        await expect(dock.locator('[data-action-item]').last()).toBeInViewport({ ratio: 1 });
        await expectSoundLayout(dock, layout, `Action items dock (${count}, ${size.name}, end)`);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    });
  }

  test(`${size.name}: Jump lands on the card and rings it; picks take rows away, then the dock`, async ({ browser }) => {
    const { context, page, errors } = await open(browser, size, JUMP[size.name]);
    try {
      const dock = page.locator('[data-action-items-dock]');
      const rows = dock.locator('[data-action-item]');
      await expect(rows).toHaveCount(5);
      // Jump to the last question, out of view while the thread shows its top.
      await page.locator('.ib-pbody').first().evaluate((body) => body.scrollTo({ top: 0 }));
      const id = (await rows.last().getAttribute('data-action-item'))!;
      const [messageId, key] = id.split('/');
      const card = page.locator(`[data-message-id="${messageId}"] [data-question-key="${key}"]`);
      await expect(card).not.toBeInViewport();
      await rows.last().locator('[data-action-item-jump]').click();
      await expect(card).toBeInViewport();
      await expect(card).toHaveClass(/ib-q-target/);
      await expect(card).toBeFocused();
      await page.screenshot({ path: join(proofDir, `jump-${size.name}.png`) });

      // Answer each question on its card: its row leaves; after the last one the dock is gone.
      for (let left = 5; left > 0; left -= 1) {
        const next = (await rows.first().getAttribute('data-action-item'))!;
        const [m, k] = next.split('/');
        await page.locator(`[data-message-id="${m}"] [data-question-key="${k}"] label`).first().click();
        await expect(rows).toHaveCount(left - 1);
        await expect(dock.locator(`[data-action-item="${next}"]`)).toHaveCount(0);
      }
      await expect(dock).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
}
