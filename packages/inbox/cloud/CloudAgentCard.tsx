import { useState } from 'react';
import { inboxCloudHostOf, INBOX_CLOUD_PRESET_NAMES, type InboxCloudAgentView, type InboxCloudSetup } from '@plannotator/core/inbox-cloud';
import { inboxApi, type CloudAgentsModel } from '../api';
import { cloudProjectApi } from '../data/cloudProject';
import { HostMark, Icon } from '../icons';
import { errorText, type Fresh } from './cloudShared';
import { CloudSetup } from './CloudSetup';
import { CloudStatus } from './CloudStatus';
import { CloudLine, CloudNewKey, CloudWakeRow } from './CloudWake';

export function CloudAgentCard({
  agent,
  projects,
  fresh,
  onModel,
  onSetup,
  onDone,
}: {
  agent: InboxCloudAgentView;
  /** The Inbox's projects, for the picker: the one project its replies wake it for (GRO-324). */
  projects: readonly { id: string; name: string }[];
  fresh: Fresh | null;
  onModel: (model: CloudAgentsModel) => void;
  onSetup: (setup: InboxCloudSetup | null) => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState<'remove' | 'pairing' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const newPairing = () => {
    setBusy('pairing');
    setError(null);
    inboxApi
      .newCloudPairing(agent.session)
      .then((answer) => {
        onModel(answer);
        onSetup(answer.setup);
      })
      .catch((cause) => setError(errorText(cause)))
      .finally(() => setBusy(null));
  };
  const remove = () => {
    setBusy('remove');
    inboxApi
      .removeCloudAgent(agent.session)
      .then(onModel)
      .catch((cause) => {
        setError(errorText(cause));
        setBusy(null);
      });
  };
  return (
    <div className="ib-cl-agent" data-cloud-agent={agent.session} data-cloud-link={agent.link.state}>
      <div className="ib-prow">
        <HostMark host={inboxCloudHostOf(agent.preset)} agent={agent.session} big />
        <span className="ib-txt">
          <span className="ib-l">{agent.name}</span>
          <span className="ib-desc">
            {INBOX_CLOUD_PRESET_NAMES[agent.preset]}
            {agent.project ? <> · new threads go in {agent.project.name}</> : null}
          </span>
          {!fresh && <CloudStatus agent={agent} />}
        </span>
        <span className="ib-ctl">
          <button type="button" className="ib-del-l" disabled={busy !== null} aria-label={`Remove ${agent.name}`} data-cloud-remove="" onClick={remove}>
            Remove
          </button>
        </span>
      </div>
      {fresh ? (
        <CloudSetup agent={agent} setup={fresh.setup} busy={busy === 'pairing'} onRetry={newPairing} onDone={onDone} />
      ) : (
        <div className="ib-cl-more">
          {agent.key_rejected_at && agent.preset !== 'muse' && <CloudNewKey agent={agent} onModel={onModel} />}
          <CloudProjectRow agent={agent} projects={projects} onModel={onModel} onError={setError} />
          <CloudWakeRow agent={agent} onModel={onModel} />
          <CloudLine k="Pairing" v="A new one stops the old one working." data={{ 'data-cloud-pairing-row': '' }}>
            <button type="button" className="ib-btn" disabled={busy !== null} onClick={newPairing} data-cloud-new-pairing="">
              {busy === 'pairing' ? 'Making…' : 'New pairing'}
            </button>
          </CloudLine>
        </div>
      )}
      {error && (
        <div className="ib-callout ib-err ib-in-card" role="alert">
          <Icon name="xCircle" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}

/**
 * The one project this cloud agent owns (GRO-324): a person's reply in one of its threads wakes it, whoever wrote
 * the thread or was addressed. Pairing sets its own place; None means no project's replies wake it. The Inbox
 * refuses a project another agent owns (`409 project_owned`), said in the card's error.
 */
function CloudProjectRow({
  agent,
  projects,
  onModel,
  onError,
}: {
  agent: InboxCloudAgentView;
  projects: readonly { id: string; name: string }[];
  onModel: (model: CloudAgentsModel) => void;
  onError: (error: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const current = agent.project?.id ?? '';
  const pick = (next: string) => {
    if (next === current) return;
    setBusy(true);
    onError(null);
    cloudProjectApi
      .set(agent.session, next || null)
      .then(onModel)
      .catch((cause) => onError(errorText(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <CloudLine
      k="Project"
      v={agent.project ? <>Replies in {agent.project.name} wake it.</> : "None: no project's replies wake it."}
      data={{ 'data-cloud-project-row': '' }}
    >
      <select
        className="ib-vkey"
        aria-label={`Project for ${agent.name}`}
        value={current}
        disabled={busy}
        onChange={(event) => pick(event.target.value)}
        data-cloud-project=""
      >
        <option value="">None</option>
        {projects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </select>
    </CloudLine>
  );
}
