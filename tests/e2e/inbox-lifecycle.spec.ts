/**
 * The action-first Inbox (GRO-509), in a real browser against the compiled binary: a thread has a lifecycle state
 * (needs you, working, stalled, finished, rejected), the list opens on "Needs you", and one group by that name
 * replaces Stopped on you, Holding up work and Waiting on you. One Inbox, agents writing through
 * `plannotator inbox mcp` (scripts/inbox-sim.ts):
 *
 *  - a Stopped question, a Holds up question, a plain question and an action item need the person; an agent
 *    message with no question is working; a thread marked stalled is stalled; an archived one is finished, one
 *    marked rejected is rejected;
 *  - the default tab is Needs you: only the four needing threads, in one group, stopped first, then holding;
 *  - each tab shows its rows and its count; All is everything not archived;
 *  - the row menu's Mark finished / rejected / working / stalled moves the row to that tab, a reload keeps it, the
 *    toast's Undo puts it back, and Clear state drops the mark;
 *  - the tab chosen survives a reload (cookie `plannotator-inbox-lifecycle-tab`);
 *  - `plannotator inbox state <id>` and `inbox state --list stalled --json` against the same Inbox say what the
 *    window says;
 *  - the tab strip and the Needs you group keep their layout (tests/e2e/layout-invariants.ts) at 1440x900 and on a
 *    phone (390x844).
 *
 * Unlike the other Inbox specs this one keeps the real default tab: tests/e2e/inbox-test.ts gives every other spec
 * the All tab (cookie) and leaves this file out.
 *
 * Build the binary first (see inbox.spec.ts), then
 * `bunx playwright test -c tests/e2e/playwright.config.ts inbox-lifecycle.spec.ts --project chromium`.
 * PNGs land in .local/proof/lifecycle/.
 */
import { expect, test, type Browser, type BrowserContext, type Page } from './inbox-test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SimAgent, scratchProject } from '../../scripts/inbox-sim';
import { NO_BROWSER } from '../helpers/no-browser';
import { inboxScratch, rememberInboxOf, removeInboxScratch } from './inbox-scratch';
import { expectSoundLayout } from './layout-invariants';

const repo = resolve(__dirname, '../..');
const binary = resolve(process.env.PLANNOTATOR_E2E_BINARY ?? join(repo, '.local/plannotator'));
const proofDir = join(resolve(process.env.PLANNOTATOR_E2E_PROOF_DIR ?? join(repo, '.local/proof')), 'lifecycle');

const COOKIE = 'plannotator-inbox-lifecycle-tab';
const TABS = ['action', 'working', 'stalled', 'finished', 'rejected', 'all'] as const;
type TabId = (typeof TABS)[number];

const SIZES = [
  { name: 'desktop', viewport: { width: 1440, height: 900 }, tabHeight: 28, rowHeight: 30 },
  { name: 'phone', viewport: { width: 390, height: 844 }, tabHeight: 44, rowHeight: 44, isMobile: true, hasTouch: true },
] as const;

const question = (prompt: string, context?: string) =>
  ['The draft is ready.', '', ':::question', prompt, '', ...(context ? [context, ''] : []), '- [ ] Yes', '- [ ] No', ':::'].join('\n');
const STOPPED = question('Retry on a 409?', 'Stopped: the retry worker cannot ship without this.');
const HOLDS = question('Detect the installed agents, or ask?', 'Holds up: the install page; the agent table.');
const PLAIN = question('Which search index should the docs use?');
const ACTION = ['The publish failed with E401.', '', ':::action', 'Sign in to npm in your terminal', 'The token on this machine expired.', '', 'Run: `npm login`', ':::'].join('\n');
const NEWS = 'The nightly build is green. Nothing to answer.';

interface World {
  url: string;
  env: Record<string, string>;
  /** The four threads that need the person, newest last sent first: stopped, holding, then the other two. */
  needs: { stopped: string; holds: string; plain: string; action: string };
  working: string;
  stalled: string;
  finished: string;
  rejected: string;
  /** Working threads the mark tests move about, one each. */
  movers: { m1: string; m2: string; m3: string; m4: string };
}

let world: World;

const cli = (...args: string[]) => spawnSync(binary, ['inbox', ...args], { env: world.env, encoding: 'utf8', timeout: 60_000 });

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ browser }: { browser: Browser }) => {
  expect(existsSync(binary), `build the binary first: ${binary}`).toBe(true);
  // Not emptied here: a failed test restarts the worker and runs beforeAll again, which would drop the earlier PNGs.
  mkdirSync(proofDir, { recursive: true });
  const root = inboxScratch('plannotator-inbox-lifecycle-e2e-');
  const dataDir = join(root, 'data');
  const env = { PATH: process.env.PATH ?? '', HOME: root, PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9', PLANNOTATOR_DATA_DIR: dataDir, PLANNOTATOR_BROWSER: NO_BROWSER, PLANNOTATOR_INBOX_CONNECT: '0' };
  const started = spawnSync(binary, ['inbox', '--background'], { env, encoding: 'utf8', timeout: 60_000 });
  expect(started.status, started.stderr).toBe(0);
  rememberInboxOf(dataDir);
  const url = new URL(started.stdout.trim()).origin;
  const project = scratchProject(join(root, 'src'), 'billing');
  const agent = await SimAgent.connect({ binary, env, name: 'Claude Code', host: 'claude-code' });
  const ids: Record<string, string> = {};
  try {
    // The oldest is the Stopped one: its place at the top of Needs you is the rule, not its age.
    for (const [key, subject, body] of [
      ['stopped', 'Retry worker', STOPPED],
      ['holds', 'Install page', HOLDS],
      ['finished', 'Release notes', NEWS],
      ['rejected', 'Pricing page copy', NEWS],
      ['stalled', 'Link checker', NEWS],
      ['working', 'Nightly build', NEWS],
      ['m1', 'Mover one', NEWS],
      ['m2', 'Mover two', NEWS],
      ['m3', 'Mover three', NEWS],
      ['m4', 'Mover four', NEWS],
      ['plain', 'Docs search', PLAIN],
      ['action', 'npm publish', ACTION],
    ] as const) {
      const sent = await agent.send({ project_path: project, subject, thread: key, body });
      ids[key] = String(sent.thread_id);
      await sleep(25);
    }
  } finally {
    await agent.close().catch(() => {});
  }
  // The archived one the way every archive before states is: resolved, no mark, so it reads as finished.
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(url);
    const status = await page.evaluate(async (id) => {
      const health = (await (await fetch('/api/inbox/health')).json()) as { serverSession: string };
      const res = await fetch(`/api/inbox/messages/${id}/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ resolved: true, serverSession: health.serverSession }) });
      return res.status;
    }, ids.finished!);
    expect(status).toBe(200);
  } finally {
    await context.close();
  }
  world = {
    url,
    env,
    needs: { stopped: ids.stopped!, holds: ids.holds!, plain: ids.plain!, action: ids.action! },
    working: ids.working!,
    stalled: ids.stalled!,
    finished: ids.finished!,
    rejected: ids.rejected!,
    movers: { m1: ids.m1!, m2: ids.m2!, m3: ids.m3!, m4: ids.m4! },
  };
  // Marks the CLI sets, as an agent sweeping the Inbox would: one stalled, one rejected.
  const stalled = cli('state', world.stalled, 'stalled');
  expect(stalled.status, stalled.stderr).toBe(0);
  const rejected = cli('state', world.rejected, 'rejected');
  expect(rejected.status, rejected.stderr).toBe(0);
});

test.afterAll(async () => {
  await removeInboxScratch();
});

type Size = (typeof SIZES)[number];

async function open(browser: Browser, size: Size | null = null, cookie?: TabId): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const options = size ? { viewport: size.viewport, ...('isMobile' in size ? { isMobile: true, hasTouch: true } : {}) } : { viewport: { width: 1440, height: 900 } };
  const context = await browser.newContext({ ...options, deviceScaleFactor: 2, colorScheme: 'dark', reducedMotion: 'reduce' });
  if (cookie) await context.addCookies([{ name: COOKIE, value: cookie, url: world.url }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${world.url}/`);
  await expect(page.locator('[data-lifecycle-tabs]')).toBeVisible();
  return { context, page, errors };
}

const tab = (page: Page, id: TabId) => page.locator(`[data-lifecycle-tabs] [data-lifecycle-tab="${id}"]`);
/** A tab with nothing in it draws no count. */
const countOf = async (page: Page, id: TabId) => {
  const count = tab(page, id).locator('.ib-n');
  return (await count.count()) === 0 ? 0 : Number((await count.textContent())?.trim());
};
const toast = (page: Page) => page.locator('[data-inbox-toast]');
const rowOf = (page: Page, id: string) => page.locator(`.ib-lbody [data-thread-id="${id}"]`);
const sorted = (ids: readonly string[]) => [...ids].sort();
const cookieOf = async (context: BrowserContext) => (await context.cookies()).find((c) => c.name === COOKIE)?.value;

async function pick(page: Page, id: TabId): Promise<void> {
  await tab(page, id).click();
  await expect(tab(page, id)).toHaveAttribute('aria-selected', 'true');
}

/** The thread ids drawn in the list, top to bottom. */
const listed = (page: Page) => page.locator('.ib-lbody [data-thread-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-thread-id')!));

async function expectRows(page: Page, ids: readonly string[], what: string): Promise<void> {
  await expect.poll(async () => sorted(await listed(page)), { message: what }).toEqual(sorted(ids));
}

/** What the Inbox says about the thread now. */
async function stateOf(id: string): Promise<{ state: string; mark?: { state: string } }> {
  const res = await fetch(`${world.url}/api/inbox/threads/${id}/lifecycle`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { lifecycle: { state: string; mark?: { state: string } } }).lifecycle;
}

async function dismissToast(page: Page): Promise<void> {
  if ((await toast(page).count()) > 0) await toast(page).locator('[data-toast-dismiss]').click();
  await expect(toast(page)).toHaveCount(0);
}

/** Right-click the thread's row on `from`'s tab and choose `item` in its menu. */
async function mark(page: Page, from: TabId, id: string, item: string, lead: string): Promise<void> {
  await dismissToast(page);
  await pick(page, from);
  const row = rowOf(page, id);
  await expect(row).toBeVisible();
  await row.click({ button: 'right' });
  await page.locator('[data-row-menu]').getByRole('menuitem', { name: item, exact: true }).click();
  await expect(toast(page)).toContainText(lead);
}

/** The thread is a row on `on`'s tab (an archived one in the archived group the tab draws) and on no other. */
async function expectOnlyOn(page: Page, id: string, on: TabId): Promise<void> {
  for (const other of ['action', 'working', 'stalled', 'finished', 'rejected'] as const) {
    await pick(page, other);
    if (other === on) {
      await expect(rowOf(page, id)).toBeVisible();
      if (other === 'finished' || other === 'rejected') await expect(page.locator(`.ib-lbody .ib-group[data-section-id="archived"][data-lifecycle-archived="${other}"] [data-thread-id="${id}"]`)).toHaveCount(1);
    } else {
      await expect(rowOf(page, id)).toHaveCount(0);
    }
  }
}

test('Needs you is the default tab: the four threads that need the person, in one group, stopped first, then holding', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  try {
    await expect(tab(page, 'action')).toHaveAttribute('aria-selected', 'true');
    const { stopped, holds, plain, action } = world.needs;
    await expectRows(page, [stopped, holds, plain, action], 'Needs you');
    const groups = page.locator('.ib-lbody .ib-group[data-section-id]');
    await expect(groups).toHaveCount(1);
    const group = page.locator('.ib-lbody .ib-group[data-section-id="needs"]');
    await expect(group).toHaveCount(1);
    await expect(group).toHaveAttribute('aria-label', 'Needs you');
    await expect(group.locator('.ib-band')).toHaveText(/^Needs you\s*4$/);
    // Stopped, then holding, whatever the age; each row keeps its own badge.
    const order = await group.locator('[data-thread-id]').evaluateAll((rows) => rows.map((row) => ({ id: row.getAttribute('data-thread-id')!, section: row.getAttribute('data-section') })));
    expect(order.slice(0, 2)).toEqual([{ id: stopped, section: 'stopped' }, { id: holds, section: 'holding' }]);
    expect(sorted(order.slice(2).map((row) => row.id))).toEqual(sorted([plain, action]));
    await expect(rowOf(page, stopped)).toContainText('Stopped');
    await expect(rowOf(page, holds)).toContainText('Holds up');
    // None of the old group names is drawn.
    for (const old of ['stopped', 'holding', 'waiting']) await expect(page.locator(`.ib-lbody [data-section-id="${old}"]`)).toHaveCount(0);
    await page.screenshot({ path: join(proofDir, 'needs-you-desktop.png') });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('each tab shows its rows and its count; All is everything not archived', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  try {
    const { stopped, holds, plain, action } = world.needs;
    const { m1, m2, m3, m4 } = world.movers;
    const live = {
      action: [stopped, holds, plain, action],
      working: [world.working, m1, m2, m3, m4],
      stalled: [world.stalled],
    };
    const expected: Record<TabId, string[]> = {
      ...live,
      finished: [world.finished],
      rejected: [world.rejected],
      all: [...live.action, ...live.working, ...live.stalled],
    };
    for (const id of TABS) await expect(tab(page, id)).toContainText(({ action: 'Needs you', working: 'Working', stalled: 'Stalled', finished: 'Finished', rejected: 'Rejected', all: 'All' } as const)[id]);
    for (const id of TABS) {
      await pick(page, id);
      await expectRows(page, expected[id], `the ${id} tab`);
      await expect(page.locator('[data-lifecycle-empty]')).toHaveCount(0);
      expect(await countOf(page, id), `the ${id} tab's count`).toBe(expected[id].length);
      if (id === 'finished' || id === 'rejected') await expect(page.locator(`.ib-lbody .ib-group[data-section-id="archived"][data-lifecycle-archived="${id}"]`)).toHaveCount(1);
    }
    await page.screenshot({ path: join(proofDir, 'all-desktop.png') });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('the tab chosen survives a reload, and a new browser opens on Needs you', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  try {
    await pick(page, 'stalled');
    await expect.poll(() => cookieOf(context)).toBe('stalled');
    await page.reload();
    await expect(tab(page, 'stalled')).toHaveAttribute('aria-selected', 'true');
    await expectRows(page, [world.stalled], 'Stalled after a reload');
    await pick(page, 'finished');
    await page.reload();
    await expect(tab(page, 'finished')).toHaveAttribute('aria-selected', 'true');
    await expectRows(page, [world.finished], 'Finished after a reload');
    await pick(page, 'action');
    await page.reload();
    await expect(tab(page, 'action')).toHaveAttribute('aria-selected', 'true');
    // A cookie the window does not know is the default, not a blank list.
    await context.addCookies([{ name: COOKIE, value: 'nonsense', url: world.url }]);
    await page.reload();
    await expect(tab(page, 'action')).toHaveAttribute('aria-selected', 'true');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
  const fresh = await open(browser);
  try {
    await expect(tab(fresh.page, 'action')).toHaveAttribute('aria-selected', 'true');
    expect(await cookieOf(fresh.context)).not.toBe('stalled');
  } finally {
    await fresh.context.close();
  }
});

for (const size of SIZES) {
  test(`${size.name}: the tab strip and the Needs you group keep their layout`, async ({ browser }) => {
    const { context, page, errors } = await open(browser, size);
    try {
      const strip = page.locator('[data-lifecycle-tabs]');
      await expect(strip).toHaveAttribute('role', 'tablist');
      await expect(strip).toHaveAttribute('aria-label', 'Thread state');
      await page.screenshot({ path: join(proofDir, `layout-${size.name}.png`) });
      await expectSoundLayout(strip, { rows: '[data-lifecycle-tab]', minRowHeight: size.tabHeight, minRows: TABS.length }, `Tab strip (${size.name})`);
      const group = page.locator('.ib-lbody .ib-group[data-section-id="needs"]');
      await expectSoundLayout(group, { rows: '[data-thread-id]', minRowHeight: size.rowHeight, minRows: 4 }, `Needs you group (${size.name})`);
      // A tab with counts and long words stays whole too: All, with every live row.
      await pick(page, 'all');
      await expectSoundLayout(strip, { rows: '[data-lifecycle-tab]', minRowHeight: size.tabHeight, minRows: TABS.length }, `Tab strip, All (${size.name})`);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test('Mark stalled, then Mark working, then Mark finished: the row follows each to its tab, a reload keeps it', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  try {
    const id = world.movers.m1;
    await mark(page, 'all', id, 'Mark stalled', 'Marked stalled');
    await expectOnlyOn(page, id, 'stalled');
    expect(await stateOf(id)).toMatchObject({ state: 'stalled', mark: { state: 'stalled' } });
    await page.reload();
    await expectOnlyOn(page, id, 'stalled');

    await mark(page, 'stalled', id, 'Mark working', 'Marked working');
    await expectOnlyOn(page, id, 'working');
    expect(await stateOf(id)).toMatchObject({ state: 'working', mark: { state: 'working' } });
    await page.reload();
    await expectOnlyOn(page, id, 'working');

    await mark(page, 'working', id, 'Mark finished', 'Marked finished');
    await expectOnlyOn(page, id, 'finished');
    expect(await stateOf(id)).toMatchObject({ state: 'finished' });
    await page.reload();
    await expectOnlyOn(page, id, 'finished');
    // Finished is archived: All, the live list, does not draw it.
    await pick(page, 'all');
    await expect(rowOf(page, id)).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('Mark rejected moves the row to Rejected; the Rejected and Finished tabs keep apart', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  try {
    const id = world.movers.m2;
    await mark(page, 'all', id, 'Mark rejected', 'Marked rejected');
    await expectOnlyOn(page, id, 'rejected');
    expect(await stateOf(id)).toMatchObject({ state: 'rejected', mark: { state: 'rejected' } });
    await page.reload();
    await expectOnlyOn(page, id, 'rejected');
    await pick(page, 'rejected');
    await expectRows(page, [world.rejected, id], 'Rejected');
    expect(await countOf(page, 'rejected')).toBe(2);
    await page.screenshot({ path: join(proofDir, 'rejected-desktop.png') });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("the toast's Undo puts the thread back, mark and archive", async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  try {
    const id = world.movers.m3;
    await mark(page, 'all', id, 'Mark finished', 'Marked finished');
    expect(await stateOf(id)).toMatchObject({ state: 'finished' });
    await toast(page).locator('[data-toast-undo]').click();
    await expect.poll(async () => (await stateOf(id)).state).toBe('working');
    expect((await stateOf(id)).mark).toBeUndefined();
    await expectOnlyOn(page, id, 'working');
    // And the same for a mark on a live thread: stalled, then Undo.
    await mark(page, 'all', id, 'Mark stalled', 'Marked stalled');
    expect((await stateOf(id)).state).toBe('stalled');
    await toast(page).locator('[data-toast-undo]').click();
    await expect.poll(async () => (await stateOf(id)).state).toBe('working');
    expect((await stateOf(id)).mark).toBeUndefined();
    await page.reload();
    await expectOnlyOn(page, id, 'working');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('Clear state is offered only while a mark stands, and drops it', async ({ browser }) => {
  const { context, page, errors } = await open(browser);
  try {
    const id = world.movers.m4;
    const menu = page.locator('[data-row-menu]');
    await pick(page, 'all');
    await rowOf(page, id).click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Mark stalled', exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Clear state', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    await mark(page, 'all', id, 'Mark stalled', 'Marked stalled');
    await dismissToast(page);
    await pick(page, 'stalled');
    await rowOf(page, id).click({ button: 'right' });
    await menu.getByRole('menuitem', { name: 'Clear state', exact: true }).click();
    await expect(toast(page)).toContainText('State cleared');
    await expect.poll(async () => (await stateOf(id)).state).toBe('working');
    expect((await stateOf(id)).mark).toBeUndefined();
    await expectOnlyOn(page, id, 'working');
    await page.reload();
    await expectOnlyOn(page, id, 'working');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('the CLI agrees with the window: `inbox state <id>` and `inbox state --list stalled --json`', async ({ browser }) => {
  const read = (id: string) => {
    const out = cli('state', id);
    expect(out.status, out.stderr).toBe(0);
    return out.stdout.split('\n')[0];
  };
  const { stopped, holds, plain, action } = world.needs;
  for (const id of [stopped, holds, plain, action]) expect(read(id)).toBe(`${id}: action`);
  expect(read(world.working)).toBe(`${world.working}: working`);
  expect(read(world.stalled)).toBe(`${world.stalled}: stalled`);
  expect(read(world.finished)).toBe(`${world.finished}: finished`);
  expect(read(world.rejected)).toBe(`${world.rejected}: rejected`);

  const list = cli('state', '--list', 'stalled', '--json');
  expect(list.status, list.stderr).toBe(0);
  const answer = JSON.parse(list.stdout) as { counts: Record<string, number>; threads: { thread_id: string; state: string }[] };
  expect(answer.threads.every((thread) => thread.state === 'stalled')).toBe(true);
  const text = cli('state', '--list', 'stalled');
  expect(text.status, text.stderr).toBe(0);
  expect(text.stdout.split('\n').filter(Boolean).map((line) => line.split('\t').slice(0, 2))).toEqual(answer.threads.map((thread) => ['stalled', thread.thread_id]));

  const { context, page, errors } = await open(browser);
  try {
    await pick(page, 'stalled');
    await expectRows(page, answer.threads.map((thread) => thread.thread_id), 'the Stalled tab against the CLI list');
    expect(answer.threads.map((thread) => thread.thread_id)).toContain(world.stalled);
    // The counts the CLI reports are the counts on the tabs.
    for (const id of ['action', 'working', 'stalled'] as const) expect(await countOf(page, id), `the ${id} count`).toBe(answer.counts[id]);
    // Finished and Rejected count only while open.
    for (const id of ['finished', 'rejected'] as const) {
      await pick(page, id);
      await expect.poll(() => countOf(page, id), { message: `the ${id} count` }).toBe(answer.counts[id]);
    }

    // A mark the CLI sets lands in the window, and the CLI reads the window's mark back.
    const set = cli('state', world.movers.m4, 'stalled');
    expect(set.status, set.stderr).toBe(0);
    await page.reload();
    await expectOnlyOn(page, world.movers.m4, 'stalled');
    const back = cli('state', world.movers.m4, 'clear');
    expect(back.status, back.stderr).toBe(0);
    expect(read(world.movers.m4)).toBe(`${world.movers.m4}: working`);
    // The window's mark, the CLI's reading.
    await mark(page, 'all', world.movers.m4, 'Mark finished', 'Marked finished');
    expect(read(world.movers.m4)).toBe(`${world.movers.m4}: finished`);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
