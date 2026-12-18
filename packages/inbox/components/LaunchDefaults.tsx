import { Fragment, useState } from 'react';
import { inboxHostName } from '@plannotator/core/inbox-types';
import { launchEffortsFor, type InboxLaunchChoice, type InboxLaunchChoices } from '@plannotator/core/inbox-launch-choice';
import type { InboxLaunchSettings } from '../api';
import { useComposeSessions } from '../compose/useComposeSessions';
import { launchDefaults } from '../data/actions/launchDefaults';
import { launchChoiceNotice, launchModelRows, pickLaunchModel } from '../compose/launchChoice';
import { ModelFilterColumn } from '../compose/LaunchChoiceMenu';
import { Row } from './AgentsSettings';
import './launchDefaults.css';

/** The lists as the CLI gives them: never with the Inbox's own default, so picking Default here is the agent's own again. */
type Lists = Omit<InboxLaunchChoices, 'inbox_default' | 'default_model' | 'default_for' | 'last'>;

/** The saved default in words: the full model (provider first) and the effort. */
function DefaultWords({ value }: { value: InboxLaunchChoice | undefined }) {
  if (!value?.model && !value?.effort) return <span data-launch-default-value="">The agent's own default</span>;
  return (
    <span data-launch-default-value="">
      {value.model && <code data-launch-default-model="">{value.model}</code>}
      {value.model && value.effort && ' · '}
      {value.effort}
    </span>
  );
}

function Editor({ name, lists, start, busy, onSave, onCancel }: { name: string; lists: Lists; start: InboxLaunchChoice; busy: boolean; onSave: (next: InboxLaunchChoice) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(start);
  const models = launchModelRows(draft, lists);
  // The levels of the model picked (Codex, OpenCode and Oh My Pi list their own); no model picked: the agent's own list.
  const efforts = launchEffortsFor(lists, draft.model);
  return (
    <div className="ib-agdef-edit" data-launch-default-edit={name}>
      {models.length > 0 && <ModelFilterColumn models={models} picked={draft.model ?? null} choices={lists} onPick={(value) => setDraft((was) => pickLaunchModel(was, lists, value))} />}
      {efforts.length > 0 && (
        <div className="ib-agdef-efforts" role="radiogroup" aria-label={`${name} ${lists.effort_word.toLowerCase()}`}>
          <span className="ib-cp-cap">{lists.effort_word}</span>
          {[null, ...efforts].map((effort) => (
            <button
              key={effort ?? ''}
              type="button"
              role="radio"
              className="ib-btn ib-sm"
              aria-checked={(draft.effort ?? null) === effort}
              data-launch-default-effort={effort ?? 'default'}
              onClick={() => setDraft(({ effort: _was, ...rest }) => (effort ? { ...rest, effort } : rest))}
            >
              {effort ?? 'Default'}
            </button>
          ))}
        </div>
      )}
      <div className="ib-agdef-act">
        <button type="button" className="ib-btn ib-sm ib-ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="ib-btn ib-sm ib-pri" disabled={busy} data-launch-default-save="" onClick={() => onSave(draft)}>
          Save
        </button>
      </div>
    </div>
  );
}

/**
 * Settings → Agents' "Inbox defaults": one row per agent New message can start (Pi and Oh My Pi apart, Conductor too),
 * the model and effort it starts with when New message is left on Default (config.json `inboxLaunch.defaults`), each
 * with Change and Reset. A saved default is listed and can be reset whatever the discovery says (a CLI that is slow,
 * gone or not answering); Change waits for the lists.
 */
export function LaunchDefaults({ launch, busy, onLaunch, onError }: { launch: InboxLaunchSettings; busy: boolean; onLaunch: (next: InboxLaunchSettings) => void; onError: (text: string | null) => void }) {
  const saved = launch.defaults;
  // A cold CLI can miss the first read entirely. Follow New message's reads while this pane is visible.
  const { model } = useComposeSessions(!!saved);
  const agents = model?.launch?.agents;
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // An older Inbox has no defaults to set.
  if (!saved) return null;
  const found = (agents ?? []).filter((agent) => agent.choices || agent.agent in saved);
  const rows = [
    ...found.map((agent) => ({ id: agent.agent, name: agent.name, choices: agent.choices })),
    ...Object.keys(saved)
      .filter((id) => !found.some((agent) => agent.agent === id))
      .map((id) => ({ id, name: inboxHostName(id), choices: undefined })),
  ];
  if (rows.length === 0 && model) return null;
  const save = async (agent: string, next: InboxLaunchChoice) => {
    if (saving) return;
    setSaving(true);
    onError(null);
    try {
      onLaunch((await launchDefaults(agent, next)).launch);
      setEditing(null);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const off = busy || saving;
  return (
    <div className="ib-agent ib-aglaunch" data-launch-defaults="">
      <div className="ib-aghead">
        <b>Inbox defaults</b>
        <span className="ib-agvia">For new sessions on this computer, including coordinator starts. CLI settings stay unchanged.</span>
      </div>
      {!model && !rows.length && (
        <div className="ib-agrow ib-agna">
          <span className="ib-agk" data-launch-default-why="">
            Reading the models…
          </span>
        </div>
      )}
      {rows.map(({ id, name, choices }) => {
        const value = saved[id];
        const ready = choices && !choices.reading && !choices.unread && (choices.models.length > 0 || choices.efforts.length > 0);
        const why = ready ? null : choices ? launchChoiceNotice(choices) || 'No models available.' : model ? 'Not available on this computer now.' : 'Reading the models…';
        return (
          <Fragment key={id}>
            <Row
              k={name}
              v={<DefaultWords value={value} />}
              sub={why && <span data-launch-default-why="">{why}</span>}
              data={{ 'data-launch-default': id }}
              r={
                <>
                  {value && (
                    <button type="button" className="ib-btn ib-sm ib-ghost" disabled={off} data-launch-default-reset="" aria-label={`Reset ${name} to its own default`} onClick={() => void save(id, {})}>
                      Reset
                    </button>
                  )}
                  <button type="button" className="ib-btn ib-sm" disabled={off || !ready} aria-expanded={editing === id} data-launch-default-change="" aria-label={`Change ${name} default`} onClick={() => setEditing(editing === id ? null : id)}>
                    Change
                  </button>
                </>
              }
            />
            {editing === id && ready && <Editor name={name} lists={{ models: choices.models, efforts: choices.efforts, model_efforts: choices.model_efforts, effort_word: choices.effort_word }} start={value ?? {}} busy={off} onSave={(next) => void save(id, next)} onCancel={() => setEditing(null)} />}
          </Fragment>
        );
      })}
    </div>
  );
}
