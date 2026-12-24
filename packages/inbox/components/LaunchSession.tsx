import { useEffect, useId, useRef, useState } from 'react';
import { inboxHostName, type InboxLaunchRecord, type InboxRun } from '@plannotator/core/inbox-types';
import type { InboxLaunchChoices } from '@plannotator/core/inbox-launch-choice';
import { copyTextToClipboard } from '@plannotator/ui/utils/clipboard';
import { apiGet, apiPost, type MachineView } from '../api';
import { hasMachineMark, inboxUrl } from '../inboxUrl';
import { inboxNow, useRunSteps } from '../data/runSteps';
import { StepList, useSecondClock } from '../parts/RunSteps';
import { ModelFilterColumn } from '../compose/LaunchChoiceMenu';
import { launchChoiceNotice } from '../compose/launchChoice';
import { errorText } from '../toastError';
import { Icon } from '../icons';
import { Modal } from './Updates';

interface SessionState {
  session: string;
  model: string | null;
  next_model?: string;
  can_restart: boolean;
  can_switch: boolean;
}

interface SessionProps {
  launch: InboxLaunchRecord;
  machine: MachineView | null;
  run: InboxRun | null;
  onChanged?: () => void;
  /** The thread's ⋯ "Change model…" (GRO-698) counts each press; the dialog opens on the Model section. */
  openSignal?: number;
}

export function LaunchSession({ launch, machine, run, onChanged, openSignal = 0 }: SessionProps) {
  const [status, setStatus] = useState<SessionState | null>(null);
  const [open, setOpen] = useState(false);
  const [choices, setChoices] = useState<InboxLaunchChoices | null>(null);
  const [busy, setBusy] = useState<'models' | 'model' | 'restart' | null>(null);
  const [error, setError] = useState('');
  const [copy, setCopy] = useState('');
  const request = useRef(0);
  const id = useId();
  const owner = machine?.id ?? null;
  const served = hasMachineMark(machine, 'session-controls') && (!machine || machine.state === 'online');
  const path = `/launch/${encodeURIComponent(launch.id)}`;
  const steps = useRunSteps(open ? launch.id : null, owner);
  useSecondClock(open && !!steps && steps.ended_at === undefined);
  // Only a new press opens it: a remount (another session on the thread) keeps the count and stays closed.
  const openedFor = useRef(openSignal);
  useEffect(() => {
    if (openSignal === openedFor.current) return;
    openedFor.current = openSignal;
    setOpen(true);
  }, [openSignal]);
  useEffect(() => {
    if (!served || busy) return;
    const controller = new AbortController();
    const turn = ++request.current;
    apiGet<SessionState>(inboxUrl(`${path}/session`, undefined, owner), controller.signal).then(
      (read) => {
        if (turn === request.current && !controller.signal.aborted) setStatus(read);
      },
      (cause) => {
        if (open && !controller.signal.aborted && turn === request.current) setError(errorText(cause, 'Could not read the session.'));
      },
    );
    return () => controller.abort();
  }, [served, owner, path, launch.model, run?.session_model, run?.state, run?.since, open, busy]);

  if (!served) return null;
  const session = status?.session ?? launch.session;
  const model = status?.model ?? run?.session_model ?? launch.model;
  const act = async (action: 'models' | 'model' | 'restart', pick?: string) => {
    if (busy) return;
    const turn = ++request.current;
    setBusy(action);
    setError('');
    setChoices(null);
    try {
      if (action === 'models') {
        const read = await apiGet<SessionState & { choices: InboxLaunchChoices | null }>(inboxUrl(`${path}/session`, 'models=1', owner));
        if (turn !== request.current) return;
        setStatus(read);
        if (read.choices?.models.length) setChoices(read.choices);
        else setError((read.choices && launchChoiceNotice(read.choices)) || 'No models available for this session.');
      } else {
        const read = await apiPost<SessionState>(inboxUrl(`${path}/${action}`, undefined, owner), { session, ...(pick ? { model: pick } : {}) });
        if (turn === request.current) setStatus(read);
        onChanged?.();
      }
    } catch (cause) {
      if (turn === request.current) setError(errorText(cause, 'The session did not change.'));
    } finally {
      setBusy(null);
    }
  };
  const restart = status?.can_restart && (run?.state === 'stopped' || run?.state === 'failed') && (
    <button type="button" className="ib-btn ib-sm" data-session-restart="" disabled={!!busy} onClick={() => void act('restart')}>{busy === 'restart' ? 'Restarting…' : 'Restart'}</button>
  );
  const close = () => {
    if (busy === 'models') ++request.current;
    setOpen(false);
    setChoices(null);
    setCopy('');
    setError('');
  };
  const name = inboxHostName(launch.agent);
  const selected = status?.next_model ?? model;
  const picked = choices && selected && launch.agent === 'codex' && !choices.models.includes(selected) ? selected.slice(selected.indexOf('/') + 1) : selected;
  return (
    <>
      <div className="ib-session-line">
        <button className="ib-run-btn" type="button" data-view-session="" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <Icon name="terminal" size={15} /> View session
        </button>
        <span className="ib-session-model" title={model}>
          {model && <span className="ib-session-model-tag">Model</span>}
          {model ?? name}
          {status?.next_model && ` · Next: ${status.next_model}`}
        </span>
        {!open && restart}
      </div>
      {!open && error && <p className="ib-error" role="alert">{error}</p>}
      {open && (
        <Modal testId="launch-session" label={`${name} session`} ownKeys initialFocus="[data-session-close]" onClose={close} className="ib-session-dialog">
          <div className="ib-session-row">
            <h2>{name} session</h2>
            <button type="button" className="ib-btn ib-sm ib-ghost" data-session-close="" onClick={close}>Close</button>
          </div>
          <h3>Session ID</h3>
          <div className="ib-session-row">
            <code data-session-id="">{session ?? 'Reading…'}</code>
            <button type="button" className="ib-btn ib-sm" data-copy-session="" aria-label="Copy session ID" disabled={!session} onClick={async () => setCopy(session && await copyTextToClipboard(session) ? 'Copied' : 'Not copied')}>
              <Icon name={copy === 'Copied' ? 'check' : 'copy'} size={14} /> <span role="status">{copy || 'Copy'}</span>
            </button>
          </div>
          <h3>Model</h3>
          <div className="ib-session-row">
            <div><bdi>{model ?? 'Not reported'}</bdi>{status?.next_model && <div className="ib-sub">Next turn: {status.next_model}</div>}</div>
            {status?.can_switch && <button type="button" className="ib-btn ib-sm" data-switch-model="" disabled={!!busy} aria-expanded={!!choices} onClick={() => choices ? setChoices(null) : void act('models')}>
              {busy === 'models' ? 'Reading models…' : busy === 'model' ? 'Switching…' : 'Switch model'} <Icon name="chevD" size={13} />
            </button>}
          </div>
          {status && !status.can_switch && (
            <p className="ib-sub" data-switch-unavailable="">
              {launch.boat
                ? 'A cloud agent runs on its own model; the Inbox cannot switch it.'
                : 'This session cannot switch models from the Inbox.'}
            </p>
          )}
          {choices && <ModelFilterColumn models={choices.models} choices={choices} picked={picked ?? null} onPick={(value) => value && void act('model', value)} sessionOnly />}
          {error && <p className="ib-error" role="alert">{error}</p>}
          <h3>Recent activity</h3>
          {steps?.steps.length ? <StepList steps={steps} id={id} now={steps.ended_at ?? inboxNow(owner)} /> : <p className="ib-sub">No activity recorded yet.</p>}
          {restart && <div className="ib-session-row ib-session-actions">{restart}</div>}
        </Modal>
      )}
    </>
  );
}
