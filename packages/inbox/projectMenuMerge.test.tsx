/**
 * Merge into… on the project menu (GRO-377): the item after Rename… and Reset name, the picker of other projects,
 * the confirm's thread count, and the owner sentence. The real ProjectRow; the combine callback and the cloud-agents
 * read are stand-ins. Cancel changes nothing. Merge calls the existing onCombine.
 *
 * DOM-gated: runs under DOM_TESTS=1 (happy-dom), from tests/dom-test-list.txt.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ProjectFolder } from './api';
import type { LabeledProject } from './projectLabels';

const hasDom = typeof document !== 'undefined';
// Static import cannot work: this file is loaded without a DOM when DOM_TESTS is unset, and ProjectRow touches document.
const { ProjectRow } = (hasDom ? await import('./components/ProjectRow') : {}) as typeof import('./components/ProjectRow');

const ALPHA = {
  id: 'prj_alpha',
  name: 'alpha',
  root: '/code/alpha',
  key: 'alpha',
  created_at: '2026-10-31T00:00:00Z',
  threads: 4,
  unread: 1,
  listed: 4,
  archived: 0,
  display_name: 'alpha',
} as ProjectFolder;
const BRAVO = { id: 'prj_bravo', name: 'bravo', root: '/code/bravo' };
const CHARLIE = { id: 'prj_charlie', name: 'charlie', root: '/code/charlie' };

type Agent = { name: string; session: string; project: { id: string; name: string } | null };

let root: Root | null = null;
let host: HTMLElement | null = null;
let combined: string[] = [];
let agents: Agent[] = [];
let savedFetch: typeof fetch;
let fetchSaved = false;

afterEach(() => {
  if (!hasDom) return;
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  combined = [];
  agents = [];
  if (fetchSaved) globalThis.fetch = savedFetch;
  fetchSaved = false;
  document.body.innerHTML = '';
});

function stubFetch() {
  if (!fetchSaved) {
    savedFetch = globalThis.fetch;
    fetchSaved = true;
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/cloud-agents')) {
      return new Response(JSON.stringify({ agents }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return savedFetch(input, init);
  }) as typeof fetch;
}

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 40; i += 1) {
    if (check()) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await act(async () => {
      await promise;
    });
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function press(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    el.click();
  });
}

/** The row, its menu open. `combine` null: the item is not offered. */
async function mount(project: ProjectFolder = ALPHA, others: readonly LabeledProject[] = [BRAVO, CHARLIE, { id: ALPHA.id, name: ALPHA.name, root: ALPHA.root }], combine: ((into: LabeledProject) => Promise<boolean>) | null = async (into) => {
  combined.push(into.id);
  return true;
}) {
  stubFetch();
  host = document.createElement('div');
  host.className = 'pn-inbox';
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
    root.render(
      <ProjectRow
        project={project}
        count={1}
        on={false}
        held={false}
        readable
        phone={false}
        onOpen={() => {}}
        onAction={() => {}}
        onRename={async () => true}
        others={others}
        onCombine={combine ?? undefined}
      />,
    );
  });
  await press(document.querySelector<HTMLElement>('.ib-pmore')!);
  await until(() => items().length > 0, 'the menu');
}

const items = () => [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim());
const dialog = () => document.querySelector<HTMLElement>('[data-dialog="project-merge"]');

test.skipIf(!hasDom)('Merge into… follows Rename… and Reset name, and is absent without Combine', async () => {
  await mount();
  expect(items()).toEqual(['Mark all as read', 'Archive all', 'Rename…', 'Reset name', 'Merge into…']);
  expect(document.querySelector('[data-project-action="merge"]')?.getAttribute('data-project-action')).toBe('merge');
  act(() => root?.unmount());
  host?.remove();
  await mount(ALPHA, [BRAVO], null);
  expect(document.querySelector('[data-project-action="merge"]')).toBeNull();
  expect(items()).toEqual(['Mark all as read', 'Archive all', 'Rename…', 'Reset name']);
});

test.skipIf(!hasDom)('the picker lists other heads, not itself; Cancel changes nothing; Merge calls onCombine with the count', async () => {
  await mount();
  await press(document.querySelector<HTMLElement>('[data-project-action="merge"]')!);
  expect(dialog()).not.toBeNull();
  const offered = [...document.querySelectorAll<HTMLElement>('[data-project-merge]')].map((el) => el.getAttribute('data-project-merge'));
  expect(offered).toEqual(['prj_bravo', 'prj_charlie']);
  expect(offered).not.toContain('prj_alpha');

  await press(document.querySelector<HTMLElement>('[data-project-merge="prj_bravo"]')!);
  const confirm = document.querySelector<HTMLElement>('[data-project-merge-confirm]')!;
  expect(confirm.getAttribute('data-merge-threads')).toBe('4');
  expect(confirm.textContent).toBe("Merge alpha into bravo? alpha's 4 threads move to bravo.");
  expect(document.querySelector('[data-project-merge-cancel]')?.textContent).toBe('Cancel');
  expect(document.querySelector('[data-project-merge-go]')?.textContent).toBe('Merge');

  await press(document.querySelector<HTMLElement>('[data-project-merge-cancel]')!);
  expect(dialog()).toBeNull();
  expect(combined).toEqual([]);

  await press(document.querySelector<HTMLElement>('.ib-pmore')!);
  await press(document.querySelector<HTMLElement>('[data-project-action="merge"]')!);
  await press(document.querySelector<HTMLElement>('[data-project-merge="prj_charlie"]')!);
  await press(document.querySelector<HTMLElement>('[data-project-merge-go]')!);
  expect(combined).toEqual(['prj_charlie']);
  expect(dialog()).toBeNull();
});

test.skipIf(!hasDom)('one thread moves, in the singular', async () => {
  await mount({ ...ALPHA, threads: 1 });
  await press(document.querySelector<HTMLElement>('[data-project-action="merge"]')!);
  await press(document.querySelector<HTMLElement>('[data-project-merge="prj_bravo"]')!);
  const confirm = document.querySelector<HTMLElement>('[data-project-merge-confirm]')!;
  expect(confirm.getAttribute('data-merge-threads')).toBe('1');
  expect(confirm.textContent).toBe("Merge alpha into bravo? alpha's 1 thread moves to bravo.");
});

test.skipIf(!hasDom)('different owners are named; a missing owner is not invented', async () => {
  agents = [
    { name: 'alphabot', session: 'cloud.alpha', project: { id: 'prj_alpha', name: 'alpha' } },
    { name: 'bravobot', session: 'cloud.bravo', project: { id: 'prj_bravo', name: 'bravo' } },
  ];
  await mount();
  await press(document.querySelector<HTMLElement>('[data-project-action="merge"]')!);
  await press(document.querySelector<HTMLElement>('[data-project-merge="prj_bravo"]')!);
  await until(() => document.querySelector('[data-owners-read]') !== null, 'the owner read');
  expect(document.querySelector('[data-owners-read]')).not.toBeNull();
  expect(document.querySelector('[data-project-merge-owners]')?.textContent).toBe("bravobot owns bravo and keeps it; alphabot stops waking for alpha's threads.");

  act(() => root?.unmount());
  host?.remove();
  agents = [{ name: 'alphabot', session: 'cloud.alpha', project: { id: 'prj_alpha', name: 'alpha' } }];
  await mount();
  await press(document.querySelector<HTMLElement>('[data-project-action="merge"]')!);
  await press(document.querySelector<HTMLElement>('[data-project-merge="prj_bravo"]')!);
  await until(() => document.querySelector('[data-owners-read]') !== null, 'the owner read');
  expect(document.querySelector('[data-owners-read]')).not.toBeNull();
  expect(document.querySelector('[data-project-merge-owners]')).toBeNull();
  expect(document.querySelector('[data-project-merge-confirm]')?.textContent).not.toContain('owns');

  act(() => root?.unmount());
  host?.remove();
  agents = [{ name: 'bravobot', session: 'cloud.bravo', project: { id: 'prj_bravo', name: 'Not the sidebar name' } }];
  await mount();
  await press(document.querySelector<HTMLElement>('[data-project-action="merge"]')!);
  await press(document.querySelector<HTMLElement>('[data-project-merge="prj_bravo"]')!);
  await until(() => document.querySelector('[data-owners-read]') !== null, 'the owner read');
  expect(document.querySelector('[data-project-merge-owners]')).toBeNull();
  expect(document.body.textContent).not.toContain('Not the sidebar name');
});
