/** Merge into… in the project's menu. The same projects, write and Undo as Rename…'s Combine. */
import { useId, useState } from 'react';
import type { ProjectFolder } from '../api';
import { plural } from '../format';
import { Icon } from '../icons';
import type { LabeledProject } from '../projectLabels';
import { Modal } from './Updates';

export function ProjectMergeDialog(props: {
  project: ProjectFolder;
  others: readonly LabeledProject[];
  onCombine: (into: LabeledProject) => Promise<boolean>;
  onClose: () => void;
  backTo: () => HTMLElement | null;
}) {
  const { project, others, onCombine, onClose } = props;
  const id = useId();
  const [picked, setPicked] = useState<string | null>(null);
  // Another window can rename or combine the destination while the question is open.
  const into = picked === null ? null : others.find((other) => other.id === picked);
  const [busy, setBusy] = useState(false);
  const merge = async () => {
    if (!into || busy) return;
    setBusy(true);
    if (await onCombine(into)) onClose();
    else setBusy(false);
  };
  return (
    <Modal labelledBy={id} describedBy={into ? `${id}-detail` : undefined} testId="project-merge" onClose={onClose} ownKeys initialFocus="button" fallbackFocus={props.backTo} className="ib-pmg">
      <h2 id={id}>
        Merge <bdi>{project.name}</bdi> into{into ? <> <bdi>{into.name}</bdi>?</> : '…'}
      </h2>
      {into ? (
        <p className="ib-sum" id={`${id}-detail`}>
          {plural(project.threads, 'thread')} will appear under <bdi>{into.name}</bdi>. No files will move.
        </p>
      ) : others.length === 0 ? (
        <p className="ib-sum">No other project on this computer.</p>
      ) : (
        <div className="ib-pmg-list">
          {others.map((other) => (
            <button key={other.id} type="button" className="ib-btn" data-project-merge={other.id} onClick={() => setPicked(other.id)}>
              <Icon name="folder" size={15} />
              <span className="ib-name" dir="auto" title={other.name}>{other.name}</span>
            </button>
          ))}
        </div>
      )}
      <div className="ib-acts-row">
        <button type="button" className="ib-btn" disabled={busy} onClick={onClose}>Cancel</button>
        {into && <button type="button" className="ib-btn ib-pri" autoFocus disabled={busy} onClick={() => void merge()}>Merge</button>}
      </div>
    </Modal>
  );
}
