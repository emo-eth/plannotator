/**
 * The layout checks in tests/e2e/layout-invariants.ts catch the breaks they name. Each fixture is a bare page (no
 * Inbox, no binary): a sound list reports nothing, and each deliberate break reports its kind, so a check that stopped
 * measuring would fail here instead of letting every spec that uses it pass on any layout.
 *
 * `bunx playwright test -c tests/e2e/playwright.config.ts layout-invariants.spec.ts`.
 */
import { expect, test, type Page } from '@playwright/test';
import { layoutProblems, type LayoutOptions } from './layout-invariants';

const NAMES = Array.from({ length: 12 }, (_, i) => `project-${i}`);

/** A list of two-line rows (a name over a path) in a box 160px high. `row` and `list` are the rows' and the box's extra CSS. */
function fixture({ row = '', list = '', path = '' }: { row?: string; list?: string; path?: string } = {}): string {
  const rows = NAMES.map((name) => `<div class="row"><b>${name}</b><small><span class="path">${path || `/Users/x/code/${name}`}</span></small></div>`).join('');
  return `<style>
    body { margin: 0; font: 14px/20px sans-serif; }
    .list { display: flex; flex-direction: column; width: 320px; max-height: 160px; ${list} }
    .row { box-sizing: border-box; padding: 4px 8px; ${row} }
    .row b, .row small { display: block; }
    .path { display: block; white-space: nowrap; }
  </style><div id="scope"><div class="list">${rows}</div></div>`;
}

const SOUND_ROW = 'flex: none;';
const SOUND_LIST = 'overflow-y: auto;';
const OPTIONS: LayoutOptions = { rows: '.row', scroller: '.list', minRowHeight: 44, minRows: NAMES.length };

async function problems(page: Page, html: string, options: LayoutOptions = OPTIONS): Promise<string[]> {
  await page.setContent(html);
  return layoutProblems(page.locator('#scope'), options);
}

/** The kind of each problem: the word before the first colon, once each. */
const kinds = (list: string[]) => [...new Set(list.map((p) => p.split(':')[0]))].sort();

test('a list whose rows keep their size and that scrolls reports nothing', async ({ page }) => {
  expect(await problems(page, fixture({ row: SOUND_ROW, list: SOUND_LIST }))).toEqual([]);
});

test('rows with a minimum height in a capped flex column are squashed: short, spilling and clipped', async ({ page }) => {
  // The column cannot hold the rows at their natural size, so each shrinks to its min-height: shorter than what it holds.
  const found = await problems(page, fixture({ row: 'min-height: 36px; overflow: hidden;', list: SOUND_LIST }));
  expect(kinds(found)).toEqual(['clipped', 'short', 'spill']);
  const bare = await problems(page, fixture({ row: 'min-height: 36px;', list: SOUND_LIST }));
  expect(kinds(bare)).toEqual(['short', 'spill']);
});

test('text cut by overflow: hidden is clipped unless it ends in an ellipsis', async ({ page }) => {
  const cut = 'overflow: hidden;';
  const long = '/Users/x/code/clients/studio/workspaces/long-lived/a-project-with-a-long-name';
  const clipped = await problems(page, fixture({ row: `${SOUND_ROW} ${cut}`, list: SOUND_LIST, path: long }).replace('.path { display: block;', `.path { overflow: hidden; display: block;`));
  expect(kinds(clipped)).toEqual(['clipped']);
  const ellipsis = await problems(page, fixture({ row: `${SOUND_ROW} ${cut}`, list: SOUND_LIST, path: long }).replace('.path { display: block;', `.path { overflow: hidden; text-overflow: ellipsis; display: block;`));
  expect(ellipsis).toEqual([]);
});

test('a list taller than its box that does not scroll is unscrollable', async ({ page }) => {
  expect(kinds(await problems(page, fixture({ row: SOUND_ROW })))).toEqual(['unscrollable']);
});

test('rows drawn over each other overlap', async ({ page }) => {
  expect(kinds(await problems(page, fixture({ row: `${SOUND_ROW} margin-bottom: -20px;`, list: SOUND_LIST })))).toEqual(['overlap']);
});

test('a scope or a required element outside the viewport is offscreen', async ({ page }) => {
  const html = fixture({ row: SOUND_ROW, list: SOUND_LIST });
  expect(kinds(await problems(page, html.replace('<div id="scope">', '<div id="scope" style="margin-left: -100px">')))).toEqual(['offscreen']);
  expect(kinds(await problems(page, html, { ...OPTIONS, mustShow: ['.nothing'] }))).toEqual(['offscreen']);
});

test('fewer rows than expected is reported, so an empty list never passes', async ({ page }) => {
  expect(kinds(await problems(page, fixture({ row: SOUND_ROW, list: SOUND_LIST }), { ...OPTIONS, minRows: NAMES.length + 1 }))).toEqual(['rows']);
});
