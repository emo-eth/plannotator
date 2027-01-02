import { afterEach, describe, expect, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { CompletionOverlay } from './CompletionOverlay';

const hasDom = typeof document !== 'undefined';
const at = (search: string) =>
  (window as unknown as { happyDOM: { setURL: (url: string) => void } }).happyDOM.setURL(`http://localhost:19432/${search}`);

async function lastLine(agentLabel: string): Promise<string> {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<CompletionOverlay submitted="feedback" title="Feedback Sent" subtitle="" agentLabel={agentLabel} />));
  const text = [...host.querySelectorAll('p')].find((p) => p.textContent?.startsWith('You can close'))!.textContent!;
  await act(async () => root.unmount());
  return text;
}

// The sentence James read (GRO-1362): where the done screen sends him.
describe.skipIf(!hasDom)('the done screen', () => {
  const previous = hasDom ? window.location.search : '';
  afterEach(() => at(previous));

  test('a link Corral opened leads back to Corral', async () => {
    at('?from=corral');
    expect(await lastLine('Claude Code')).toBe('You can close this tab and return to Corral.');
  });

  test('else it names the agent, and nobody when none is known', async () => {
    at('');
    expect(await lastLine('Codex')).toBe('You can close this tab and return to Codex.');
    expect(await lastLine('Coding Agent')).toBe('You can close this tab.');
  });
});
