import { DIFF_FONT_OPTIONS, DISPLAY_WORDS, FONT_WORDS, POWER_UP_WORDS, SECTION_WORDS, SEMANTIC_WORDS } from '@plannotator/ui/components/settings/reviewSettingsWords';
import { AGENT_STATUS_DESC, AGENT_STATUS_LABEL } from './agents/agentStatus';
import { cloudAgentsOnOf } from './cloud/cloudAgentsOn';
import { INBOX_SYSTEM_SWITCH_SHOWN } from '@plannotator/core/inbox-types';
import type { SettingsPageProps } from './components/Settings';
import { STRAIGHT_IN_DESC, STRAIGHT_IN_LABEL } from './components/StraightInRow';
import { WRITING_STYLE_TITLE } from './components/WritingStyleSettings';
import { CONTENTS_DOTS_DESC, CONTENTS_DOTS_LABEL } from './data/contentsDots';
import { LIST_LOOK_DEFAULT, LIST_LOOK_OFF } from './listLook';
import { HARNESSES } from './harnesses';
import { isTouchPhone } from './phone';
import { ROWS_MAIN_CONTROLS, ROWS_MORE_CONTROLS, ROWS_PRESETS, type RowsControl } from './rowsControls';
import type { SettingsSection } from './settingsRoute';
import { splitViewSetting } from './panes/beside';
import { straightInSetting } from './data/actions/straightIn';

/** A setting's visible label, then the other words a person may type for it (never its section's name). */
export type SettingEntry = readonly [label: string, keywords: string];

const rowsControlEntry = (prefix: string) => (control: RowsControl): SettingEntry => [
  prefix + control.label,
  [control.desc?.(LIST_LOOK_DEFAULT), control.desc?.(LIST_LOOK_OFF), ...(control.kind === 'seg' ? control.choices.map((choice) => choice.label) : [])].join(' '),
];

const rowEntries: SettingEntry[] = [
  ...ROWS_PRESETS.map((preset): SettingEntry => [preset.label, 'Start from preset look']),
  ['Undo', 'Revert changes'],
  ['Reset', 'Reset to default Balanced'],
  ...ROWS_MAIN_CONTROLS.map(rowsControlEntry('')),
  ...ROWS_MORE_CONTROLS.map(rowsControlEntry('More choices › ')),
];

/** The entries while `shown`, else none: a row that is not on the page must not match. */
const when = (shown: unknown, ...entries: SettingEntry[]): SettingEntry[] => (shown ? entries : []);

/**
 * Every setting a person can find in Settings, by section, as words only (Settings.tsx and its section files hold the
 * rows; this is their searchable form). Built from the page's props, so a row that the page leaves out (an older
 * Inbox, a phone, Code review only, a switch without its handler) is left out here too. Reuse the words, never
 * load the lazy Reviews page or search personal values like prompts, messages and account details.
 * `cloudPairing`: the Inbox offers to pair a cloud agent (useCloudAgentsGate.ts); its section can show without it.
 */
export function settingsSearchIndex(props: SettingsPageProps, cloudPairing: boolean): Record<SettingsSection, SettingEntry[]> {
  const { settings, phone = false } = props;
  const reviewOnly = settings?.full_inbox?.on === false;
  const experimental = settings?.experimental && props.onToggleExperimental ? settings.experimental : null;
  const codeReviewOn = settings?.code_review?.on === true && !!props.onToggleCodeReview;
  const fullInbox = settings?.full_inbox;
  const launch = settings?.launch;
  const richAgents = !!props.onAgents && !!(props.agents || launch);
  const phonesOn = settings?.phones === true;
  const full = !reviewOnly;

  const prompts = settings?.prompts;

  return {
    general: [
      ...when(props.updateRow, ['Plannotator version', 'Check now for updates new release']),
      ...when(settings?.cookie_host && props.onToggleCookieHost, ['Open Plannotator at plannotator.localhost', 'This browser the computer’s browser cookie host url address localhost']),
      ...when(props.onTakeTour, ['Tour', 'Getting started take the tour walkthrough onboarding demo']),
      ...when(!isTouchPhone(), ['Single-key shortcuts', 'Keyboard keys hotkeys when you are not typing speech input screen reader quick keys Escape'], ['Show keys on buttons', 'Keyboard key hints shortcuts letters sidebar Help menu']),
      ['Desktop notifications', 'When an agent sends you something alerts browser permission notify push new threads and questions'],
      ...when(settings?.notifications.enabled && props.permission === 'granted', ['Test notification', 'Send a test notification alert']),
      ...when(props.permission !== 'unsupported', ['Notifications reach you', 'Tabs allowed per address browsers devices']),
      ...when(props.sound, ['Play a sound', 'Audio chime volume mute questions and new threads every agent message ring']),
      ...when(settings?.mark_read_warning && props.onToggleMarkReadWarning, ['Warn before Mark read sets questions aside', 'Confirm confirmation dialog warning close open questions']),
      ...when(straightInSetting(settings), [STRAIGHT_IN_LABEL, `${STRAIGHT_IN_DESC} auto insert`]),
    ],
    appearance: [
      ['Theme', 'Light dark match system color scheme mode night day also plan review code review and annotate'],
      ['Colors', 'Palette themes light half dark half color scheme'],
      ['Text size', 'Font size default applies to the whole Inbox bigger smaller larger zoom scale 12 13 14 15 px'],
      ['Font', 'Applies to the whole Inbox code keeps its own font custom font name theme default typeface family document serif sans monospace'],
      ['Sidebar', 'What shows and where right-click layout customize sections order pin hide'],
      [AGENT_STATUS_LABEL, `${AGENT_STATUS_DESC} activity icons dots`],
      ...when(!phone, [CONTENTS_DOTS_LABEL, CONTENTS_DOTS_DESC]),
      ['Copy shimmer', 'A band of light crosses the highlight when you copy animation'],
      ...when(splitViewSetting(settings) && !phone, ['Threads side by side', 'Panes split view open several threads at once right-click a thread and choose open to the side or drag it next to the open one layout columns']),
    ],
    capabilities: [
      ...when(fullInbox && props.onToggleFullInbox && (reviewOnly || fullInbox.chosen), ['Full Inbox', 'Questions decisions finished work code review only']),
      ...when(full && settings?.board && props.onToggleBoard, ['Board', 'A page of the work in flight one card per piece that your agents keep current cards kanban']),
      ...when(full && settings?.steps && props.onToggleSteps, ['Checklist', 'Your agents plan for the work in a thread one step per line steps tasks todo progress']),
      ...when(settings?.decision_mode && props.onToggleDecisionMode, ['Decision mode', 'Answer a thread’s questions one at a time in a focused window from its open questions answers wait as drafts until you press Send approvals']),
      ...when(full && settings?.scheduled_threads && props.onToggleScheduled, ['Routines', 'An agent runs a saved prompt on the schedule you pick scheduled threads recurring cron repeat']),
      ...when(experimental?.swarm, ['Swarm', 'Several agents work one thread as a team ghost thread parallel']),
      ...when(full && settings?.code_review && props.onToggleCodeReview, ['Code review', 'Review your agents code changes and your pull requests from GitHub and GitLab guided reviews diffs PR feedback']),
      ...when(codeReviewOn && settings?.chapter_diagrams && props.onToggleChapterDiagrams, ['Chapter diagrams', 'Agents may add a diagram above a chapter’s code review visual mermaid']),
      ...when(codeReviewOn && settings?.system && props.onToggleSystem && (INBOX_SYSTEM_SWITCH_SHOWN || settings.system.on), ['System', 'A drawing of each project’s system code review']),
      ...when(experimental?.thread_pane, ['Work and decisions', 'Experimental side pane in each thread what agents are working on waiting decided']),
      ...when(experimental?.coordinator, ['Coordinators', 'Experimental orchestrator for your agents one chat starts and manages threads across your projects']),
      ...when(experimental?.assistant, ['Inbox assistant', 'Experimental New message runs as agent model effort']),
      ...when(experimental?.super, ['Super threads', 'Experimental events from GitHub and your apps']),
      ...when(settings?.float_drafts && props.onToggleFloatDrafts, ['Float reply drafts', 'Experimental floating keep an unsent reply in a small window in the corner when you leave its thread']),
      ...when(experimental?.grid, ['Grid', 'Deprecated agent grid page']),
    ],
    rows: rowEntries,
    reviews: [
      [SECTION_WORDS.display.title, SECTION_WORDS.display.description],
      ...when(!phone, [DISPLAY_WORDS.layout, 'Diff layout side by side']),
      [DISPLAY_WORDS.wrap, 'Diff wrapping overflow'],
      [DISPLAY_WORDS.lineNumbers, 'Diff gutter'],
      [DISPLAY_WORDS.backgrounds, 'Diff line colors'],
      [DISPLAY_WORDS.backgroundStrength, 'Diff intensity'],
      [DISPLAY_WORDS.changeMarks, 'Diff indicators bars signs'],
      [DISPLAY_WORDS.changedWords, 'Diff word highlighting'],
      [DISPLAY_WORDS.tabSize, 'Diff indentation'],
      [DISPLAY_WORDS.wholeFile, 'Diff expand unchanged lines'],
      [FONT_WORDS.label, `${FONT_WORDS.description} ${DIFF_FONT_OPTIONS.map((option) => option.label).join(' ')}`],
      [FONT_WORDS.sizeLabel, FONT_WORDS.sizeDescription],
      [SEMANTIC_WORDS.master, SEMANTIC_WORDS.masterDescription],
      [SEMANTIC_WORDS.moved, SEMANTIC_WORDS.movedDescription],
      [POWER_UP_WORDS.label, 'Semantic diffs provider model Jev TypeSafe OpenAI API key Clef Workers AI token Cloudflare account ID custom endpoint URL auth header'],
      [POWER_UP_WORDS.motion, `Power Up still ${POWER_UP_WORDS.motionDescription}`],
    ],
    agents: richAgents
      ? [
          ...when(launch && !launch.unsupported, ['Start agents from New message', 'Launch start sessions compose Windows']),
          ...when(launch?.enabled && launch.defaults, ['Inbox defaults', 'Agent model selection choose model effort reasoning level default for new sessions Claude Code Codex Pi OpenCode Oh My Pi Conductor']),
          ...when(launch?.enabled, ['Start new sessions with full permissions', 'Bypass permissions yolo sandbox approvals never ask'], ['Start new agents in', 'Rex T3 Code Orca Boat terminal app background'], ['Scratch folders', 'Scratch directory folder path']),
          ...when(launch?.enabled && launch.settings_file !== undefined, ['Claude settings file', 'Claude Code settings.json path']),
          ['Reaches the Inbox', 'Agent connection tool MCP found detected'],
          ['The Inbox tool', 'plannotator_inbox tool switch Claude Code Pi OpenCode'],
          ...when(full, ['Reminder at session start', 'Inbox reminder prompt']),
          ['Note in its instructions', 'Agent rules file CLAUDE.md AGENTS.md'],
          ['Connect agent', `Copy prompt harness not found on this computer ${HARNESSES.map((harness) => harness.label).join(' ')}`],
          ['Open sessions', 'Reload restart commands older plugin'],
          ['Account', 'Sign in Codex OpenCode usage'],
        ]
      : [
          ['The Inbox in your agent’s tools', 'plannotator_inbox tool switch Claude Code Pi OpenCode environment'],
          ['Connect an agent', `Copy prompt harness picker ${HARNESSES.map((harness) => harness.label).join(' ')}`],
        ],
    'cloud-agents': [
      ...when(cloudPairing, ['Paired agents', 'Cloud agent Claude Code routine Grok Bot Muse Hermes Agent OpenClaw remote server'], ['Pair a cloud agent', 'Pair another cloud agent link']),
      ...when(cloudAgentsOnOf(settings), ['Start agents in the cloud', 'Link your own boat or Conductor account key Keychain Make a key']),
    ],
    prompts: [
      ...when(prompts?.rules, ['Rules for your agents', 'Your own words all agents edit add rule don’t ask again agent decisions']),
      ...when(prompts?.writing_style, [WRITING_STYLE_TITLE, 'Writing style tone default custom added to what every agent reads before it writes to your Inbox']),
      ...when(prompts, ['Inbox reminder', 'Sent once when a session starts reminder text shared custom per agent']),
      ...when(prompts?.guide, ['Guided reviews', 'Guide instructions standing brief from the Inbox review page or VS Code']),
      ...when(prompts, ['Plan, review and annotate', `Read-only config.json ${prompts?.others.map((item) => `${item.group_label} ${item.label} ${item.key}`).join(' ')}`]),
    ],
    devices: [
      ...when(phonesOn, ['Phones', 'Paired phone pair a phone QR code mobile iPhone Android'], ['How your phone reaches this computer', 'Wi-Fi LAN local network tailnet']),
      ...when(settings?.tailscale, ['Over your tailnet', 'Reach the Inbox over Tailscale remote access VPN serve expose https laptop tablet']),
      ['Cloudflare', 'Reach the Inbox through Cloudflare access tunnel remote Zero Trust domain e-mail token setup sessions address'],
    ],
    machines: [
      ['Linked machines', 'Link another machine link code address six digits unlink update merged view'],
      ['Not sent', 'Unsent messages waiting for a machine no longer linked'],
    ],
    accounts: [
      ['Plannotator account', 'Sign in sign out cloud login'],
      ...when(settings?.linear_key, ['Linear', 'API key token LINEAR_API_KEY']),
      ['Claude Code', 'Usage meter limits add remove account switch machines refresh'],
    ],
    voice: [
      ['Voice', 'Adds a microphone to the reply box hold it to talk or tap it dictation speech to text transcribe audio'],
      ['Phones only', 'Hide the microphone on computers'],
      ['Transcribed by', 'Transcription engine Codex login OpenAI API key own server address OPENAI_API_KEY'],
    ],
    activity: [
      ['Activity', 'Chart range 7 days 30 days 90 days All usage'],
      ['Insights', 'Decisions by day who asks trends answered skipped waiting'],
      ['Download as CSV', 'Export data'],
    ],
    archived: [
      ['Archived threads', 'Unarchive restore archive list by project'],
    ],
    storage: [
      ['By project', 'Disk space size bytes threads delete thread delete project messages attached files annotations'],
      ['Delete old archived threads', 'Clean up free space older than 30 90 days a year'],
    ],
    about: [
      ['Plannotator version', 'Update now restart to update check now release build what’s new'],
      ['Tell me when a new version is out', 'Update checks notice'],
      ['Keep Plannotator up to date', 'Automatic auto update install'],
      ['Reload sessions after an update', 'Idle Pi Claude Code reload'],
      ['Privacy', 'Usage data analytics telemetry stats collected'],
      ['Where things are', 'Data folder directory MCP for other agents URL command'],
    ],
  };
}
