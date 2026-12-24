import { expect, test } from 'bun:test';
import { matchSettings } from './settingsSearch';
import { settingsSearchIndex } from './settingsSearchIndex';
import { SETTINGS_SECTIONS, type SettingsSection } from './settingsRoute';
import type { SettingsPageProps } from './components/Settings';
import type { SettingsModel } from './api';

const base: SettingsPageProps = {
  settings: null, context: null, error: null, permission: 'default', tailscaleBusy: false,
  onToggleTool() {}, onToggleTailscale() {}, onToggleNotifications() {},
  async onDeleteThread() {}, async onDeleteProject() {},
};
const index = settingsSearchIndex(base, true);
const find = (query: string, visible: readonly SettingsSection[] = SETTINGS_SECTIONS) => matchSettings(query, visible, index);

test('setting terms combine with section names, regardless of spacing, case or order', () => {
  expect([...find('  SIZE   Appearance text  ')]).toEqual([['appearance', ['Text size']]]);
  expect(find('appearance whole inbox').get('appearance')).toContain('Text size');
  expect(find('looks inbox').has('appearance')).toBe(true);
  expect(find('appearance dark sidebar').size).toBe(0);
});

test('choice labels find the control, including settings behind More choices', () => {
  expect(find('rows roomy').get('rows')).toContain('Spacing');
  expect(find('rows badge shape').get('rows')?.join(' ')).toContain('Badge shape');
});

test('a hidden section does not leak into search; the same query finds it when available', () => {
  expect(find('wrap long lines', ['general', 'appearance']).size).toBe(0);
  expect(find('wrap long lines', ['general', 'appearance', 'reviews']).get('reviews')).toContain('Wrap long lines');
});

test('pairing a cloud agent is found only while the Inbox offers it', () => {
  expect(find('pair cloud agent').get('cloud-agents')).toContain('Pair a cloud agent');
  expect(matchSettings('openclaw', ['cloud-agents'], settingsSearchIndex(base, false)).size).toBe(0);
});

test('an exact section name opens that section first, ahead of mentions in other sections', () => {
  expect([...find('agents').keys()][0]).toBe('agents');
  expect([...find('remote devices').keys()][0]).toBe('devices');
});

test('an exact control wins over a mention; review-only and phone layouts omit unavailable switches', () => {
  const settings = { notifications: { enabled: false, dismissed: false, allowed_origin: null }, code_review: { on: true }, board: { on: true } } as SettingsModel;
  const props = { ...base, settings, onToggleCodeReview() {}, onToggleBoard() {} };
  const results = matchSettings('code review', SETTINGS_SECTIONS, settingsSearchIndex(props, true));
  expect([...results.keys()][0]).toBe('capabilities');
  expect(results.has('appearance')).toBe(true);
  const limited = settingsSearchIndex({ ...props, phone: true, settings: { ...settings, full_inbox: { on: false } } }, true);
  expect(matchSettings('kanban', SETTINGS_SECTIONS, limited).size).toBe(0);
  expect(matchSettings('annotation minimap', SETTINGS_SECTIONS, limited).size).toBe(0);
  expect(matchSettings('annotation minimap', SETTINGS_SECTIONS, index).has('appearance')).toBe(true);
});
