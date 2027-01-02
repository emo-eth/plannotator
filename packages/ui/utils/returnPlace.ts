import { AGENT_CONFIG } from '@plannotator/core/agents';

/**
 * Where the done screen sends the person (GRO-1362). Corral adds `from=corral` to a review link it opens, and that wins:
 * the person came from there, whichever agent reads the answer. Else it is the agent, and null when no agent is known.
 */
export function returnPlace(search: string, agentLabel: string): string | null {
  if (new URLSearchParams(search).get('from') === 'corral') return 'Corral';
  return agentLabel === AGENT_CONFIG.unnamed.name ? null : agentLabel;
}
