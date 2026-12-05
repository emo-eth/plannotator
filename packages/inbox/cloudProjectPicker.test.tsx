/**
 * Settings → Cloud agents: the project picker on a paired agent's card (GRO-324). The agent owns the project picked
 * there and its replies in that project's threads wake it; None means no project's replies do. What
 * regresses: a picker that lists no projects or cannot clear, a choice that never reaches
 * `POST /api/inbox/cloud-agents/:session/project`, a refusal that reads as saved, or a card that shows the old
 * project after a refused change.
 *
 * DOM-gated (DOM_TESTS=1, happy-dom), from tests/dom-test-list.txt.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { InboxCloudAgentView } from '@plannotator/core/inbox-cloud';
import { InboxApiError } from './api';
import { cloudProjectApi, type CloudAgentsWithProjects as CloudAgentsModel } from './data/cloudProject';

const hasDom = typeof document !== 'undefined';
const { CloudAgentCard } = (hasDom ? await import('./cloud/CloudAgentCard') : {}) as typeof import('./cloud/CloudAgentCard');

let root: Root | null = null;
let host: HTMLElement | null = null;
const original = cloudProjectApi.set;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  cloudProjectApi.set = original;
});

const PROJECTS = [
  { id: 'prj_creatordex', name: 'creatordex' },
  { id: 'prj_saddle', name: 'saddle' },
];

const agent = (project: { id: string; name: string } | null): InboxCloudAgentView =>
  ({
    session: 'cloud.000000005add',
    name: 'saddler',
    preset: 'other',
    project,
    created_at: '2026-12-01T00:00:00.000Z',
    wake: true,
    key_rejected_at: null,
    link: { state: 'connected', last_seen_at: null },
  }) as InboxCloudAgentView;

async function mount(view: InboxCloudAgentView, onModel: (model: CloudAgentsModel) => void) {
  host = document.createElement('div');
  document.body.appendChild(host);
  /** Draw the card again with the agent the Inbox answered (as Settings does after a save). */
  const render = async (next: InboxCloudAgentView) =>
    act(async () => {
      root = root ?? createRoot(host!);
      root.render(<CloudAgentCard agent={next} projects={PROJECTS} fresh={null} onModel={onModel} onSetup={() => {}} onDone={() => {}} />);
    });
  await render(view);
  return { el: host, render };
}

test.skipIf(!hasDom)('the picker lists the Inbox projects and None, and a pick reaches the route', async () => {
  const calls: { session: string; projectId: string | null }[] = [];
  const models: CloudAgentsModel[] = [];
  cloudProjectApi.set = async (session, projectId) => {
    calls.push({ session, projectId });
    const model = { agents: [agent(projectId ? { id: projectId, name: 'saddle' } : null)], projects: PROJECTS };
    models.push(model);
    return { ...model, agent: model.agents[0]! };
  };
  const { el, render } = await mount(agent(null), (model) => models.push(model));
  const select = el.querySelector<HTMLSelectElement>('[data-cloud-project]')!;
  expect([...select.options].map((option) => option.textContent)).toEqual(['None', 'creatordex', 'saddle']);
  expect(select.value).toBe('');
  expect(el.querySelector('[data-cloud-project-row]')!.textContent).toContain("None: no project's replies wake it.");

  await act(async () => {
    select.value = 'prj_saddle';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(calls).toEqual([{ session: 'cloud.000000005add', projectId: 'prj_saddle' }]);
  expect(models.at(-1)?.agents[0]?.project).toEqual({ id: 'prj_saddle', name: 'saddle' });

  await render(agent({ id: 'prj_saddle', name: 'saddle' }));
  const after = el.querySelector<HTMLSelectElement>('[data-cloud-project]')!;
  expect(after.value).toBe('prj_saddle');
  await act(async () => {
    after.value = '';
    after.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(calls.at(-1)).toEqual({ session: 'cloud.000000005add', projectId: null });
});

test.skipIf(!hasDom)("another agent's project is refused, and the card says so", async () => {
  cloudProjectApi.set = async () => {
    throw new InboxApiError(409, 'project_owned', "creatordex is creatordex's project already: a project has one cloud agent.");
  };
  const { el } = await mount(agent({ id: 'prj_saddle', name: 'saddle' }), () => {});
  const select = el.querySelector<HTMLSelectElement>('[data-cloud-project]')!;
  await act(async () => {
    select.value = 'prj_creatordex';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(el.querySelector('[role="alert"]')?.textContent).toContain("creatordex is creatordex's project already");
  // Nothing was saved: the picker shows the project it had.
  expect(el.querySelector<HTMLSelectElement>('[data-cloud-project]')!.value).toBe('prj_saddle');
});
