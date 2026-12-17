import { SETTINGS_SECTION_LABEL, type SettingsSection } from './settingsRoute';
import type { SettingEntry } from './settingsSearchIndex';

export const LEDE: Record<SettingsSection, string> = {
  general: 'How the Inbox gets your attention.',
  appearance: 'How the Inbox looks.',
  // Rows draws its own lede, with Undo and Reset beside it (RowsSettings.tsx).
  rows: '',
  reviews: 'How a review reads, here and in code review. A change made in either holds in both.',
  agents: "How each agent on this computer reaches the Inbox and learns when to use it. A change applies to that agent's next session; sessions already running keep what they started with.",
  'cloud-agents': 'Agents that run on other machines: on your own cloud accounts, and ones you pair.',
  accounts: '',
  prompts: "What Plannotator tells your agents. A change applies to each agent's next session.",
  devices: 'Your phone, and browsers on your other devices.',
  machines: 'Your other computers with Plannotator. Each keeps its own Inbox; this one shows their threads too.',
  voice: 'Speak a reply instead of typing it.',
  archived: 'Threads you archived stay out of the list. Unarchive one to put it back and open it.',
  storage: '',
  about: 'The version, and how Plannotator keeps itself up to date.',
  capabilities: 'What the Inbox does beyond your messages. Each switch turns a whole feature on or off.',
  activity: 'Your threads hour by hour: one row per thread in the order they began, a mark for each hour with messages. Under it, the decisions you made.',
};

const normalize = (text: string) => text.toLowerCase().replace(/[-‑–—]/g, ' ').replace(/[’']/g, '');

/** All words must describe the same setting, not unrelated controls on one page. */
export function matchSettings(query: string, visible: readonly SettingsSection[], index: Record<SettingsSection, SettingEntry[]>) {
  const terms = normalize(query).trim().split(/\s+/);
  const phrase = terms.join(' ');
  const results = new Map<SettingsSection, string[]>();
  // Enter on “Agents” or “Code review” should open that page or switch, not a mention in another description.
  const exact = visible.find((id) => normalize(SETTINGS_SECTION_LABEL[id]) === phrase);
  if (exact) results.set(exact, []);
  const related = new Map<SettingsSection, string[]>();
  for (const id of visible) {
    const title = normalize(SETTINGS_SECTION_LABEL[id]);
    const remaining = terms.filter((word) => !title.includes(word));
    if (!remaining.length) {
      if (id !== exact) related.set(id, []);
      continue;
    }
    const matches = (text: string) => {
      const words = normalize(text);
      return remaining.every((word) => words.includes(word));
    };
    const labels: string[] = [];
    for (const [label, keywords] of index[id]) {
      if (normalize(label) === phrase) labels.unshift(label);
      else if (matches(`${label} ${keywords}`)) labels.push(label);
    }
    if (labels.length && normalize(labels[0]) === phrase) results.set(id, labels);
    else if (labels.length || matches(LEDE[id])) related.set(id, labels);
  }
  for (const [id, labels] of related) results.set(id, labels);
  return results;
}
