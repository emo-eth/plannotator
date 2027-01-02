import { describe, expect, test } from 'bun:test';
import { getAgentName } from '@plannotator/core/agents';
import { returnPlace } from '../utils/returnPlace';

describe('where the done screen sends the person (GRO-1362)', () => {
  test('a link Corral opened leads back to Corral, whichever agent reads it', () => {
    expect(returnPlace('?from=corral', getAgentName('claude-code'))).toBe('Corral');
    expect(returnPlace('?from=corral', getAgentName('unnamed'))).toBe('Corral');
  });

  test('else it is the agent, and nothing when none is known', () => {
    expect(returnPlace('', getAgentName('codex'))).toBe('Codex');
    expect(returnPlace('', getAgentName('unnamed'))).toBeNull();
  });
});
