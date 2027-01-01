/**
 * New message's model menu for "New OpenCode session": OpenCode's default named on the button and the Default row; and
 * when its list is being read or can't be read, the button still there, Default picked, and one line that says why.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { InboxLaunchChoices } from '@plannotator/core/inbox-launch-choice';
import { expectFocusOn } from '../../tests/helpers/focus';

const hasDom = typeof document !== 'undefined';
const { useLaunchChoice } = (hasDom ? await import('./compose/useLaunchChoice') : {}) as typeof import('./compose/useLaunchChoice');

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const many = ['opencode/big-pickle', 'ollama/qwen2.5-coder:32b', 'vercel/anthropic/claude-sonnet-4.5', 'opencode/grok-code', 'anthropic/claude-sonnet-4-5', 'anthropic/claude-opus-4-5', 'openai/gpt-5', 'openai/gpt-5-codex', 'google/gemini-2.5-pro', 'openrouter/meta-llama/llama-4'];
const listed: InboxLaunchChoices = { models: many, efforts: ['low', 'high'], effort_word: 'Variant', primary_agents: ['build', 'plan'], model_efforts: Object.fromEntries(many.map((m) => [m, ['low', 'high']])) };
const unread = (why: NonNullable<InboxLaunchChoices['unread']>): InboxLaunchChoices => ({ models: [], efforts: [], effort_word: 'Variant', unread: why });
const reading: InboxLaunchChoices = { models: [], efforts: [], effort_word: 'Variant', reading: true };

let sent: Record<string, unknown> = {};
const said: string[] = [];
/** Escapes that reach the dialog around the menu (one there would close the whole New message). */
let dialogEscapes = 0;
function Compose({ choices, phone = false, defaultFor = PROJECT }: { choices: InboxLaunchChoices; phone?: boolean; defaultFor?: string | null }) {
  const launch = useLaunchChoice(':opencode', choices, phone, { defaultFor, say: (words) => said.push(words) });
  sent = launch.send;
  return (
    <div className="pn-inbox" onKeyDown={(event) => event.key === 'Escape' && dialogEscapes++}>
      {launch.button('ib-cp-tobtn')}
      {launch.menu()}
    </div>
  );
}

const PROJECT = 'prj_harbor';

function mount(choices: InboxLaunchChoices, phone = false, defaultFor: string | null = PROJECT) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  said.length = 0;
  dialogEscapes = 0;
  act(() => root!.render(<Compose choices={choices} phone={phone} defaultFor={defaultFor} />));
  const rerender = (next: InboxLaunchChoices, nextFor: string | null = defaultFor) => act(() => root!.render(<Compose choices={next} phone={phone} defaultFor={nextFor} />));
  const button = () => host!.querySelector<HTMLButtonElement>('.ib-cp-lchbtn');
  const open = () => act(() => button()!.click());
  const menu = () => host!.querySelector<HTMLElement>('[data-compose-choices]');
  const columns = () => [...host!.querySelectorAll<HTMLElement>('[data-compose-choice-menu]')].map((col) => col.dataset.composeChoiceMenu);
  const notice = () => host!.querySelector<HTMLElement>('[data-compose-choice-notice]');
  return { button, open, menu, columns, notice, rerender };
}

test.skipIf(!hasDom)('a known default is named on the button and on the Default row, its provider after it; a picked model shows itself', () => {
  const t = mount({ ...listed, default_model: 'opencode/big-pickle', default_for: PROJECT });
  expect(t.button()!.dataset.composeChoice).toBe('Default (big-pickle)');
  // Only the name may give way: the brackets are their own parts.
  expect(t.button()!.querySelector('.ib-cp-lchdn')!.textContent).toBe('big-pickle');
  expect(t.button()!.querySelector('.ib-cp-lchw')!.textContent).toBe('Default (big-pickle)');
  t.open();
  const row = t.menu()!.querySelector<HTMLElement>('[data-compose-choice-value="default"]')!;
  expect(row.getAttribute('aria-checked')).toBe('true');
  expect(row.querySelector('.ib-cp-lchdef > span:first-child')!.textContent).toBe('Default (big-pickle)');
  expect(row.querySelector('.ib-cp-lchprov')!.textContent).toBe('opencode');
  expect(t.notice()).toBeNull();
  act(() => t.menu()!.querySelector<HTMLButtonElement>('[data-compose-choice-value="ollama/qwen2.5-coder:32b"]')!.click());
  expect(t.button()!.textContent).toContain('ollama/qwen2.5-coder:32b');
  expect(t.button()!.querySelector('.ib-cp-lchw')).toBeNull();
  expect(sent).toEqual({ model: 'ollama/qwen2.5-coder:32b' });
});

test.skipIf(!hasDom)('a short list (no filter) names the default on its Default row too', () => {
  const t = mount({ models: ['opencode/big-pickle', 'ollama/qwen2.5-coder:32b'], efforts: [], effort_word: 'Variant', default_model: 'opencode/big-pickle', default_for: PROJECT });
  t.open();
  const row = t.menu()!.querySelector<HTMLElement>('[data-compose-choice-menu="model"] [data-compose-choice-value="default"]')!;
  expect(row.textContent).toBe('Default (big-pickle)opencode');
});

test.skipIf(!hasDom)('a short list tells two providers\' models of one name apart, on their rows and on the button (#5824)', () => {
  const t = mount({ models: ['cliproxyapi/gpt-6.3-astra', 'openai/gpt-6.3-astra', 'openai/gpt-5.5'], efforts: [], effort_word: 'Thinking' });
  t.open();
  const row = (model: string) => t.menu()!.querySelector<HTMLButtonElement>(`[data-compose-choice-value="${model}"]`)!;
  expect(row('cliproxyapi/gpt-6.3-astra').querySelector('.ib-cp-lchprov')!.textContent).toBe('cliproxyapi');
  expect(row('openai/gpt-6.3-astra').querySelector('.ib-cp-lchprov')!.textContent).toBe('openai');
  expect(row('openai/gpt-5.5').textContent).toBe('gpt-5.5openai');
  act(() => row('openai/gpt-6.3-astra').click());
  expect(t.button()!.textContent).toBe('openai/gpt-6.3-astra');
});

test.skipIf(!hasDom)('an unknown default reads as before: "Default model" and a plain Default row', () => {
  const t = mount(listed);
  expect(t.button()!.dataset.composeChoice).toBe('Default model');
  t.open();
  const row = t.menu()!.querySelector<HTMLElement>('[data-compose-choice-value="default"]')!;
  expect(row.textContent).toBe('Default');
  expect(row.querySelector('.ib-cp-lchprov')).toBeNull();
  expect(t.menu()!.getAttribute('aria-label')).toBe('Model, variant and agent');
});

test.skipIf(!hasDom)("a list that can't be read keeps the button; the menu is Model, Default picked, and one line that says why", () => {
  for (const [why, words] of [
    ['timeout', "Couldn't read OpenCode's models: it took longer than 30 seconds."],
    ['exit', "Couldn't read OpenCode's models: OpenCode stopped with an error."],
    ['empty', 'OpenCode has no models set up.'],
  ] as const) {
    const t = mount(unread(why));
    expect(t.button()!.dataset.composeChoice).toBe('Default model');
    t.open();
    expect(t.menu()!.getAttribute('aria-label')).toBe('Model');
    expect(t.columns()).toEqual(['model']);
    const rows = [...t.menu()!.querySelectorAll<HTMLElement>('[data-compose-choice-value]')];
    expect(rows.map((row) => [row.dataset.composeChoiceValue, row.getAttribute('aria-checked')])).toEqual([['default', 'true']]);
    expect(t.notice()!.textContent).toBe(words);
    expect(t.notice()!.classList.contains('ib-cp-fnotice')).toBe(true);
    expect(t.notice()!.querySelector('.ib-spin')).toBeNull();
    // Default sends nothing: OpenCode decides, as with no menu at all.
    expect(sent).toEqual({});
    act(() => root?.unmount());
    host?.remove();
  }
  root = null;
  host = null;
});

test.skipIf(!hasDom)('while the list is read: the button, Default picked, and a spinner with "Reading OpenCode\'s models…"; a phone\'s header reads "Model"', () => {
  const t = mount(reading, true);
  expect(t.button()!.dataset.composeChoice).toBe('Default model');
  t.open();
  expect(t.menu()!.querySelector('.ib-cp-pickhead > span')!.textContent).toBe('Model');
  expect(t.notice()!.textContent).toBe("Reading OpenCode's models…");
  expect(t.notice()!.querySelector('.ib-spin')).not.toBeNull();
  expect(t.menu()!.querySelector('[data-compose-choice-value="default"]')!.getAttribute('aria-checked')).toBe('true');
});

test.skipIf(!hasDom)('the default is named only for the folder it was read in: a folder switch reads "Default model" until its own is read; a typed folder names none', () => {
  const t = mount({ ...listed, default_model: 'opencode/big-pickle', default_for: PROJECT });
  expect(t.button()!.dataset.composeChoice).toBe('Default (big-pickle)');
  // To names another project: the old folder's name is not shown for it.
  t.rerender({ ...listed, default_model: 'opencode/big-pickle', default_for: PROJECT }, 'prj_billing');
  expect(t.button()!.dataset.composeChoice).toBe('Default model');
  t.rerender({ ...listed, default_model: 'ollama/qwen2.5-coder:32b', default_for: 'prj_billing' }, 'prj_billing');
  expect(t.button()!.dataset.composeChoice).toBe('Default (qwen2.5-coder:32b)');
  // A typed folder (no project id): no name, whatever the block says.
  t.rerender({ ...listed, default_model: 'opencode/big-pickle', default_for: PROJECT }, null);
  expect(t.button()!.dataset.composeChoice).toBe('Default model');
  // A block with no `default_for` (read for no folder): no name.
  t.rerender({ ...listed, default_model: 'opencode/big-pickle' }, PROJECT);
  expect(t.button()!.dataset.composeChoice).toBe('Default model');
});

test.skipIf(!hasDom)('the list read while the menu is open: focus moves to the filter that replaced the focused Default row, and Escape closes the menu only', () => {
  const t = mount(reading);
  t.open();
  const defaultRow = t.menu()!.querySelector<HTMLElement>('[data-compose-choice-value="default"]')!;
  expectFocusOn(defaultRow, 'the Default row');
  t.rerender(listed);
  const filter = t.menu()!.querySelector<HTMLInputElement>('[data-compose-choice-filter]')!;
  expectFocusOn(filter, "the menu's filter");
  act(() => void filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(t.menu()).toBeNull();
  expect(dialogEscapes).toBe(0);
});

test.skipIf(!hasDom)('a change that leaves the focused row in the menu never moves focus', () => {
  const short: InboxLaunchChoices = { models: ['opencode/big-pickle', 'ollama/qwen2.5-coder:32b'], efforts: [], effort_word: 'Variant' };
  const t = mount(reading);
  t.open();
  const defaultRow = t.menu()!.querySelector<HTMLElement>('[data-compose-choice-value="default"]')!;
  t.rerender(short);
  expectFocusOn(defaultRow, 'the Default row');
});

test.skipIf(!hasDom)('the notice is a menu item named by its line, and the Default row is described by it; a change in the open menu is said', () => {
  const t = mount(reading);
  t.open();
  const notice = t.notice()!;
  expect(notice.getAttribute('role')).toBe('menuitem');
  expect(notice.getAttribute('aria-disabled')).toBe('true');
  const describe = (row: HTMLElement) => document.getElementById(row.getAttribute('aria-describedby') ?? '')?.textContent;
  expect(document.getElementById(notice.getAttribute('aria-labelledby')!)!.textContent).toBe("Reading OpenCode's models…");
  expect(describe(t.menu()!.querySelector<HTMLElement>('[data-compose-choice-value="default"]')!)).toBe("Reading OpenCode's models…");
  t.rerender(unread('timeout'));
  expect(describe(t.menu()!.querySelector<HTMLElement>('[data-compose-choice-value="default"]')!)).toBe("Couldn't read OpenCode's models: it took longer than 30 seconds.");
  expect(said).toEqual(["Couldn't read OpenCode's models: it took longer than 30 seconds."]);
  t.rerender(listed);
  expect(said.at(-1)).toBe('Model, variant and agent');
  expect(t.menu()!.querySelector('[data-compose-choice-value="default"]')!.hasAttribute('aria-describedby')).toBe(false);
});

const pair: InboxLaunchChoices = {
  models: ['cliproxyapi/claude-opus-5-5', 'anthropic/claude-opus-5-5'],
  efforts: ['low', 'high'],
  effort_word: 'Thinking',
  model_efforts: { 'cliproxyapi/claude-opus-5-5': ['low', 'high'], 'anthropic/claude-opus-5-5': ['low'] },
};
const modelRows = (t: ReturnType<typeof mount>) => [...t.menu()!.querySelectorAll<HTMLElement>('[data-compose-choice-menu="model"] [data-compose-choice-value]')].map((row) => row.textContent);

test.skipIf(!hasDom)("the Inbox's default is named whole on the button and Default row, wins over the folder's and stays through a folder switch; a short list tells same-named models apart; Default sends nothing", () => {
  const t = mount({ ...pair, default_model: 'opencode/big-pickle', default_for: PROJECT, inbox_default: { model: 'cliproxyapi/claude-opus-5-5', effort: 'high' } });
  expect(t.button()!.dataset.composeChoice).toBe('Default (cliproxyapi/claude-opus-5-5) · high');
  expect(sent).toEqual({});
  t.open();
  expect(modelRows(t)).toEqual(['Default (cliproxyapi/claude-opus-5-5)', 'claude-opus-5-5cliproxyapi', 'claude-opus-5-5anthropic']);
  expect(t.menu()!.querySelector('[data-compose-choice-menu="effort"] [data-compose-choice-value="default"]')!.textContent).toBe('Default (high)');
  // To names another folder: its OpenCode default is not read yet, the Inbox's is the owner's and stays.
  t.rerender({ ...pair, default_model: 'opencode/big-pickle', default_for: PROJECT, inbox_default: { model: 'cliproxyapi/claude-opus-5-5', effort: 'high' } }, 'prj_billing');
  expect(t.button()!.dataset.composeChoice).toBe('Default (cliproxyapi/claude-opus-5-5) · high');
  // An explicit pick wins, and an explicit one leaves Default sending nothing again.
  act(() => t.menu()!.querySelector<HTMLButtonElement>('[data-compose-choice-value="anthropic/claude-opus-5-5"]')!.click());
  expect(t.button()!.dataset.composeChoice).toBe('anthropic/claude-opus-5-5');
  expect(sent).toEqual({ model: 'anthropic/claude-opus-5-5' });
  act(() => t.menu()!.querySelector<HTMLButtonElement>('[data-compose-choice-menu="model"] [data-compose-choice-value="default"]')!.click());
  expect(sent).toEqual({});
});

test.skipIf(!hasDom)("an Inbox default of only an effort keeps the folder's own default model in the name, and leaves the effort off another model that can't take it", () => {
  const choices: InboxLaunchChoices = { ...pair, default_model: 'opencode/big-pickle', default_for: PROJECT, inbox_default: { effort: 'high' } };
  const t = mount(choices);
  expect(t.button()!.dataset.composeChoice).toBe('Default (big-pickle) · high');
  expect(sent).toEqual({});
  t.rerender(choices, 'prj_billing');
  expect(t.button()!.dataset.composeChoice).toBe('Default model · high');
  t.open();
  act(() => t.menu()!.querySelector<HTMLButtonElement>('[data-compose-choice-value="anthropic/claude-opus-5-5"]')!.click());
  expect(t.button()!.dataset.composeChoice).toBe('anthropic/claude-opus-5-5');
  expect(sent).toEqual({ model: 'anthropic/claude-opus-5-5' });
});

test.skipIf(!hasDom)("a remembered pick and an explicit effort win over the Inbox's default; its model is named while OpenCode's list is being read", () => {
  const inbox = { model: 'cliproxyapi/claude-opus-5-5', effort: 'high' };
  const t = mount({ ...pair, inbox_default: inbox, last: { model: 'anthropic/claude-opus-5-5', effort: 'low' } });
  expect(t.button()!.dataset.composeChoice).toBe('anthropic/claude-opus-5-5 · low');
  expect(sent).toEqual({ model: 'anthropic/claude-opus-5-5', effort: 'low' });
  t.rerender({ ...pair, inbox_default: inbox, last: { effort: 'low' } });
  expect(t.button()!.dataset.composeChoice).toBe('Default (cliproxyapi/claude-opus-5-5) · low');
  expect(sent).toEqual({ effort: 'low' });
  t.rerender({ ...reading, inbox_default: inbox });
  expect(t.button()!.dataset.composeChoice).toBe('Default (cliproxyapi/claude-opus-5-5)');
  expect(sent).toEqual({});
});
