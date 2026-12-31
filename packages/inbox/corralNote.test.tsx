/**
 * A Grok bot whose wake address was taken away works in Corral now (fork GRO-1167): the thread says so above its
 * reply box and in place of "Saved for" under a reply that waits, each with the link to the same thread there. The
 * failures this catches: a person who answers a bot that reads nothing here and is not told, a notice for a bot that
 * still wakes, and a wake that will never go drawn over the notice. The thread pane alone with a stand-in sessions
 * route (`corral` on the connection); no server.
 *
 * DOM-gated: runs under DOM_TESTS=1 (happy-dom), from tests/dom-test-list.txt.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { InboxDecision, InboxMessageWire, InboxProject, InboxQuestion, InboxTag, InboxThread } from '@plannotator/core/inbox-types';
import type { InboxCloudWake } from '@plannotator/core/inbox-cloud';
import { INBOX_CORRAL_TEXT } from '@plannotator/core/inbox-delivery-line';
import { parseInboxQuestionBlocks } from '@plannotator/core/inbox-questions';

const hasDom = typeof document !== 'undefined';
const { ThreadPane } = (hasDom ? await import('./components/Thread') : {}) as typeof import('./components/Thread');
const { DecisionCard } = (hasDom ? await import('./decisions/DecisionCard') : {}) as typeof import('./decisions/DecisionCard');

const PROJECT: InboxProject = { id: 'prj_1', key: 'ledger-abcdef', name: 'ledger', root: '/work/ledger', created_at: '2026-11-29T10:00:00.000Z' };
const ASKED = 'msg_01M4XXVG0ZCPSD10B1KPG7A6AA';
const REPLY = 'msg_01M4XXVG0ZCPSD10B1KPG7A6AB';
const BOT = 'cloud_grok_1';
const TAGGED = 'cloud_grok_2';
const HREF = `https://studio.example.ts.net:47950/inbox/#thread=${ASKED}`;
const POLLS = { busy: null, idle_since: null, send_now: false, polls: true };
const MOVED = { ...POLLS, corral: HREF };

function thread({ reply = true, wake, tags }: { reply?: boolean; wake?: InboxCloudWake; tags?: InboxTag[] } = {}): InboxThread {
  const asked: InboxMessageWire = {
    id: ASKED,
    project_id: PROJECT.id,
    thread_id: ASKED,
    reply_to: null,
    author: { kind: 'agent', host: 'cloud-grok', name: 'Ledger bot', session: BOT },
    subject: 'Ship the worker',
    subject_question: null,
    body: 'Ship the worker today?',
    created_at: '2026-11-29T17:00:00.000Z',
    resolved_at: null,
    idempotency_key: null,
  };
  const answer: InboxMessageWire = {
    id: REPLY,
    project_id: PROJECT.id,
    thread_id: ASKED,
    reply_to: ASKED,
    author: { kind: 'person' },
    subject: null,
    body: 'Yes, ship it.',
    created_at: '2026-11-29T17:05:00.000Z',
    resolved_at: null,
    idempotency_key: 'k1',
    ...(wake ? { cloud_wake: wake } : {}),
    ...(tags ? { tags } : {}),
  };
  return { thread_id: ASKED, project: PROJECT, subject: asked.subject, thread_name: null, resolved_at: null, messages: reply ? [asked, answer] : [asked] };
}

let root: Root | null = null;
let host: HTMLElement | null = null;
let savedFetch: typeof fetch;
let connections: Record<string, typeof POLLS & { corral?: string }> = {};

beforeEach(() => {
  if (!hasDom) return;
  connections = {};
  savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.includes('/attachments')) return Response.json({ serverSession: 's', attachments: [], annotations: [] });
    if (path.includes('/sessions')) {
      const params = new URL(path, 'http://inbox.test').searchParams;
      const asked = params.get('asker');
      const recipients = (params.get('recipients') ?? '').split(',').filter(Boolean);
      return Response.json({
        serverSession: 's',
        home: '/home/me',
        project: PROJECT,
        sessions: [],
        ...(asked && connections[asked] ? { asker: { session: asked, live: true, connection: connections[asked] } } : {}),
        ...(recipients.length ? { recipients: Object.fromEntries(recipients.map((session) => [session, connections[session] ?? null])) } : {}),
      });
    }
    return Response.json({});
  }) as typeof fetch;
});

afterEach(() => {
  if (!hasDom) return;
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  globalThis.fetch = savedFetch;
});

async function render(value: InboxThread) {
  host = document.createElement('div');
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
  });
  act(() => {
    root!.render(
      <div className="pn-inbox">
        <ThreadPane thread={value} sent={{ at: '2026-11-29T17:05:00.000Z', checked_at: null }} onQuestions={() => {}} onChanged={async () => {}} onClose={() => {}} file={null} onOpenFile={() => {}} onOpenGuide={() => {}} />
      </div>,
    );
  });
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return host;
}

function expectNotice(where: Element | null) {
  expect(where).not.toBeNull();
  expect(where!.textContent).toContain(INBOX_CORRAL_TEXT);
  expect(where!.textContent).not.toContain('Saved for');
  const link = where!.querySelector('a[data-corral-link]')!;
  expect(link.textContent).toBe('answer there');
  expect(link.getAttribute('href')).toBe(HREF);
}

test.skipIf(!hasDom)('before any reply: the notice is above the reply box, and Reply is still there', async () => {
  connections[BOT] = MOVED;
  const el = await render(thread({ reply: false }));
  expectNotice(el.querySelector('[data-corral-note]'));
  expect(el.querySelector('[data-reply-button]')).not.toBeNull();
});

test.skipIf(!hasDom)('a reply that waits: the notice in place of "Saved for"', async () => {
  connections[BOT] = MOVED;
  const el = await render(thread());
  const line = el.querySelector('.ib-delivered');
  expectNotice(line);
  expect(line!.getAttribute('data-delivery')).toBe('saved');
  expectNotice(el.querySelector('[data-corral-note]'));
});

test.skipIf(!hasDom)('a bot that did not move: no notice, and the usual line', async () => {
  connections[BOT] = POLLS;
  const el = await render(thread());
  expect(el.querySelector('[data-corral-note]')).toBeNull();
  expect(el.querySelector('[data-corral-link]')).toBeNull();
  expect(el.querySelector('.ib-delivered')!.textContent).toContain('Saved for');
});

test.skipIf(!hasDom)('a wake still held when the address went never goes: the notice, not "Wakes … at"; one that went keeps its line', async () => {
  connections[BOT] = MOVED;
  const at = '2026-11-29T17:05:01.000Z';
  const held = await render(thread({ wake: { state: 'held', name: 'Ledger bot', preset: 'grok-bot', at, next_at: at } }));
  expectNotice(held.querySelector('.ib-delivered'));
  expect(held.textContent).not.toContain('Wakes Ledger bot');
  act(() => root!.unmount());
  held.remove();
  const started = await render(thread({ wake: { state: 'started', name: 'Ledger bot', preset: 'grok-bot', at } }));
  expect(started.textContent).toContain('Woke Ledger bot');
  expect(started.querySelector('.ib-delivered [data-corral-link]')).toBeNull();
});

/** Decision mode's card for a question the bot asked (`DecisionCard`), over the same stand-in sessions route. */
async function renderCard() {
  const body = ':::question\nShip the worker?\n- [ ] Yes\n- [ ] No\n:::';
  const key = parseInboxQuestionBlocks(body)[0]!.key;
  const message = { ...thread({ reply: false }).messages[0]!, body } as InboxMessageWire;
  const question = { key, position: 0, kind: 'single', prompt: 'Ship the worker?', context: null, choices: [], recommendation: null, suggested_text: null, stopped: null, holds_up: [], asked_by_agent_id: null, orphaned: false, state: 'open', answer: null, revision: 0, sent_revision: 0, picked_by: null, picked_at: null, sent_reply_id: null, message_id: ASKED, superseded_by: null } as InboxQuestion;
  const decision = {
    id: `${ASKED}/${key}`,
    question,
    message: { id: ASKED, created_at: message.created_at, author: message.author, excerpt: null },
    pictures: { inline: [], attachments: [] },
    thread: { id: ASKED, subject: 'Ship the worker', thread_name: null, project: { id: PROJECT.id, name: PROJECT.name }, section: 'waiting' },
    session: { key: `s:cloud-grok\u0000${BOT}`, host: 'cloud-grok', session: BOT, name: 'Ledger bot', wakes: false },
  } as unknown as InboxDecision;
  host = document.createElement('div');
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
  });
  act(() => {
    root!.render(
      <div className="pn-inbox">
        <DecisionCard decision={decision} body={{ message, projectRoot: PROJECT.root, repo: null, answers: new Map(), footerFor: () => null }} stamp={null} onPick={() => {}} onAction={() => {}} onOpenThread={() => {}} onOpenMessage={() => {}} onOpenFileRef={() => {}} onImage={() => {}} onPicture={() => {}} onOptionSet={() => {}} onTryPrototype={() => {}} fieldOpenRef={{ current: null }} />
      </div>,
    );
  });
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return host;
}

test.skipIf(!hasDom)('decision mode: the card of a bot that moved has the notice and its link before the answer; an ordinary bot has none', async () => {
  connections[BOT] = MOVED;
  const el = await renderCard();
  const note = el.querySelector('[data-corral-note]');
  expectNotice(note);
  const question = el.querySelector('fieldset[data-question-key]');
  expect(question).not.toBeNull();
  expect(note!.compareDocumentPosition(question!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  act(() => root!.unmount());
  el.remove();
  connections[BOT] = POLLS;
  const plain = await renderCard();
  expect(plain.querySelector('fieldset[data-question-key]')).not.toBeNull();
  expect(plain.querySelector('[data-corral-note]')).toBeNull();
});

test.skipIf(!hasDom)('a reply that tags a second bot that moved: its line says so too', async () => {
  connections[BOT] = MOVED;
  connections[TAGGED] = MOVED;
  const el = await render(thread({ tags: [{ host: 'cloud-grok', session: TAGGED, label: 'Second bot', wakes: false }] }));
  expectNotice(el.querySelector('[data-tag-line][data-owner]'));
  expectNotice(el.querySelector(`[data-tag-line="${TAGGED}"]`));
});
