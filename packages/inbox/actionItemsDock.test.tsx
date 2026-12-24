import { afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseInboxQuestionBlocks } from '@plannotator/core/inbox-questions';
import type { InboxMessageWire, InboxProject, InboxQuestion, InboxThread } from '@plannotator/core/inbox-types';
import { expectFocusOn } from '../../tests/helpers/focus';
import { sized, tooltipOf, unhover } from './testing/tooltip';

const hasDom = typeof document !== 'undefined';
const { ThreadPane } = (hasDom ? await import('./components/Thread') : {}) as typeof import('./components/Thread');

const PROJECT: InboxProject = { id: 'prj_1', key: 'harbor-abcdef', name: 'harbor', root: '/work/harbor', created_at: '2026-11-27T16:00:00.000Z' };
const AGENT = { kind: 'agent' as const, host: 'claude-code', session: 'ses_a', name: null };
const FIRST = 'msg_01M4H6G73M9H3Z32T859E72DPY';
const SECOND = 'msg_01M4H8QK2V7D9C1X5RZ3N0AB4T';

const block = (prompt: string) => [':::question', prompt, '', '- [ ] Yes', '- [ ] No', ':::'].join('\n');

function questionsOf(body: string, messageId: string): InboxQuestion[] {
  return parseInboxQuestionBlocks(body).map((q) => ({
    key: q.key, position: q.position, kind: q.kind, prompt: q.prompt, context: q.parsed.context, choices: q.parsed.choices, recommendation: null, suggested_text: null,
    stopped: null, holds_up: [], asked_by_agent_id: 'ses_a', orphaned: false, state: 'open', answer: null, revision: 0, sent_revision: 0,
    picked_by: null, picked_at: null, sent_reply_id: null, message_id: messageId, superseded_by: null,
  }));
}

function thread(open = true): InboxThread {
  const one = `Runner is up.\n\n${block('Keep the old Jenkins job for a week?')}`;
  const two = `Docs are next.\n\n${block('Ship the docs today?')}\n\n${block('Tag a release after?')}`;
  const base = { project_id: PROJECT.id, thread_id: FIRST, subject: null, resolved_at: null, idempotency_key: null };
  const messages: InboxMessageWire[] = [
    { ...base, id: FIRST, reply_to: null, author: AGENT, subject: 'Runner', body: open ? one : 'Runner is up.', created_at: '2026-11-27T17:00:00.000Z', questions: open ? questionsOf(one, FIRST) : [] },
    { ...base, id: SECOND, reply_to: FIRST, author: AGENT, body: open ? two : 'Docs are next.', created_at: '2026-11-27T17:10:00.000Z', questions: open ? questionsOf(two, SECOND) : [] },
  ];
  return { thread_id: FIRST, project: PROJECT, subject: 'Runner', thread_name: null, resolved_at: null, messages };
}

let root: Root | null = null;
let host: HTMLElement | null = null;
let savedFetch: typeof fetch;
let savedScroll: typeof Element.prototype.scrollIntoView;
let scrolled: Element[] = [];
/** The thread as the server holds it: a pick changes it, and the pane is drawn again from it. */
let current: InboxThread | null = null;

beforeEach(() => {
  if (!hasDom) return;
  savedFetch = globalThis.fetch;
  savedScroll = Element.prototype.scrollIntoView;
  scrolled = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (init?.method === 'POST') {
      // The server's pick: the question is saved as picked, and the message's questions come back.
      const id = /messages\/([^/]+)\/picks$/.exec(path)?.[1];
      if (!id || !current) return Response.json({ questions: [] });
      const [pick] = (JSON.parse(String(init.body)) as { questions: { key: string; answer: InboxQuestion['answer'] }[] }).questions;
      current = { ...current, messages: current.messages.map((m) => (m.id === id ? { ...m, questions: m.questions!.map((q) => (q.key === pick!.key ? { ...q, state: 'picked', answer: pick!.answer, revision: q.revision + 1 } : q)) } : m)) };
      return Response.json({ questions: current.messages.find((m) => m.id === id)!.questions });
    }
    if (path.includes('/attachments')) return Response.json({ serverSession: 's', attachments: [], annotations: [] });
    if (path.includes('/sessions')) return Response.json({ home: null, project: PROJECT, sessions: [] });
    return Response.json({});
  }) as typeof fetch;
});

afterEach(() => {
  if (!hasDom) return;
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  current = null;
  globalThis.fetch = savedFetch;
  Element.prototype.scrollIntoView = savedScroll;
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

const pane = (data: InboxThread) => (
  <div className="pn-inbox">
    <ThreadPane thread={data} sent={null} onQuestions={() => root!.render(pane(current!))} onChanged={async () => {}} onClose={() => {}} file={null} onOpenFile={() => {}} onOpenGuide={() => {}} />
  </div>
);

async function render(data: InboxThread) {
  current = data;
  host = document.createElement('div');
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
    root.render(pane(data));
  });
  await settle();
}

const dockRows = () => [...host!.querySelectorAll<HTMLElement>('[data-action-items-dock] [data-action-item]')];

test.skipIf(!hasDom)('no open question: no dock', async () => {
  await render(thread(false));
  expect(host!.querySelector('[data-action-items-dock]')).toBeNull();
});

test.skipIf(!hasDom)('lists every open question across messages, oldest first, and a pick takes its row away', async () => {
  const data = thread();
  await render(data);
  expect(dockRows().map((r) => r.textContent?.replace('Jump', '').trim())).toEqual(['Keep the old Jenkins job for a week?', 'Ship the docs today?', 'Tag a release after?']);
  expect(host!.querySelector('[data-action-items-dock] h3')?.textContent).toContain('3');
  expect(host!.querySelectorAll('[data-action-items-dock] [title]')).toHaveLength(0);
  const prompt = host!.querySelector<HTMLElement>('.ib-aidock-p')!;
  sized(prompt, 120, 100);
  expect(await tooltipOf(prompt)).toBe('Keep the old Jenkins job for a week?');
  unhover(prompt);

  // Answer the first question on its card: its row leaves at once.
  const key = data.messages[0]!.questions![0]!.key;
  const card = host!.querySelector(`[data-message-id="${FIRST}"] [data-question-key="${key}"]`)!;
  await choose(card);
  await settle();
  expect(dockRows().map((r) => r.dataset.actionItem)).toEqual(data.messages[1]!.questions!.map((q) => `${SECOND}/${q.key}`));

  // Answer the other two: the dock goes.
  for (const q of data.messages[1]!.questions!) {
    const c = host!.querySelector(`[data-message-id="${SECOND}"] [data-question-key="${q.key}"]`)!;
    await choose(c);
    await settle();
  }
  expect(host!.querySelector('[data-action-items-dock]')).toBeNull();
});

test.skipIf(!hasDom)('Jump scrolls to the question card in its message and rings it', async () => {
  const data = thread();
  await render(data);
  const target = data.messages[1]!.questions![1]!;
  const row = host!.querySelector(`[data-action-item="${SECOND}/${target.key}"]`)!;
  await act(async () => row.querySelector<HTMLButtonElement>('[data-action-item-jump]')!.click());
  await settle();
  const card = host!.querySelector<HTMLElement>(`[data-message-id="${SECOND}"] [data-question-key="${target.key}"]`)!;
  expect(scrolled).toContain(card);
  expect(card.classList.contains('ib-q-target')).toBe(true);
  expectFocusOn(card, 'the jumped-to question card');
});

/** Picks the card's first choice by clicking its row text, as a person does. */
async function choose(card: Element) {
  const row = card.querySelector('label')!.querySelector('span')!;
  await act(async () => row.click());
}
