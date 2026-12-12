/**
 * Merge into… (the project's ⋯, this machine only; ProjectRow.tsx). A picker of the other projects (heads, not this
 * one), then a confirm that this project's threads move into the one picked. Confirm calls the row's existing
 * onCombine. Undo stays the toast that combine already shows. No new key: Escape and a click outside close it, as
 * every Inbox dialog.
 */
import { useId, useRef, useState } from 'react';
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
}) {
  const id = useId();
  const source = props.project.name;
  const heads = props.others.filter((project) => project.id !== props.project.id);
  const [into, setInto] = useState<LabeledProject | null>(null);
  const [busy, setBusy] = useState(false);
  const sent = useRef(false);
  const threads = props.project.threads;
  const merge = async () => {
    if (!into || sent.current) return;
    sent.current = true;
    setBusy(true);
    const done = await props.onCombine(into);
    if (done) props.onClose();
    else {
      sent.current = false;
      setBusy(false);
    }
  };
  return (
    <Modal
      labelledBy={`${id}-t`}
      describedBy={into ? `${id}-d` : `${id}-pick`}
      testId="project-merge"
      onClose={props.onClose}
      ownKeys
      initialFocus={into ? '[data-project-merge-go]' : heads.length > 0 ? '[data-project-merge-list] button' : '[data-project-merge-cancel]'}
    >
      <h2 id={`${id}-t`}>Merge into…</h2>
      {into ? (
        <div data-project-merge-step="confirm">
          <p className="ib-sum" id={`${id}-d`} data-project-merge-confirm="" data-merge-threads={threads}>
            Merge <b dir="auto">{source}</b> into <b dir="auto">{into.name}</b>? <b dir="auto">{source}</b>'s {plural(threads, 'thread')} {threads === 1 ? 'moves' : 'move'} to <b dir="auto">{into.name}</b>.
          </p>
          <div className="ib-acts-row">
            <button type="button" className="ib-btn" disabled={busy} onClick={props.onClose} data-project-merge-cancel="">
              Cancel
            </button>
            <button type="button" className="ib-btn ib-pri" disabled={busy} onClick={() => void merge()} data-project-merge-go="">
              Merge
            </button>
          </div>
        </div>
      ) : (
        <div data-project-merge-step="pick">
          <p className="ib-sum" id={`${id}-pick`}>
            {heads.length === 0 ? 'No other project on this computer.' : 'Pick the project this one goes into.'}
          </p>
          {heads.length > 0 && (
            <div className="ib-notes ib-pmg-list" role="listbox" aria-label="Projects" data-project-merge-list="">
              {heads.map((project) => (
                <button key={project.id} type="button" role="option" aria-selected={false} className="ib-btn" data-project-merge={project.id} onClick={() => setInto(project)}>
                  <Icon name="folder" size={15} />
                  <span className="ib-name" dir="auto">
                    {project.name}
                  </span>
                </button>
              ))}
            </div>
          )}
          <div className="ib-acts-row">
            <button type="button" className="ib-btn" onClick={props.onClose} data-project-merge-cancel="">
              Cancel
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
