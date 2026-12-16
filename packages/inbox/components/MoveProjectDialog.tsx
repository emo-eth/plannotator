/** Both menus ask the window to move a thread. Undo uses the actual source, which may be a combined member. */
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Menu } from '@base-ui/react/menu';
import type { ProjectFolder } from '../api';
import { isImeCompositionKey } from '@plannotator/ui/utils/commentSubmitKey';
import { canMoveThread, moveThread } from '../data/actions/moveThread';
import { Icon } from '../icons';
import { shortProjectNames } from '../projectLabels';
import { errorToast } from '../toastError';
import { endThreadMove, moveProjectChoices, startThreadMove, useThreadMoveAsk, type ThreadMoveAsk } from '../thread/threadMove';
import type { ProjectWritesHost } from '../projectWrites';
import { Modal } from './Updates';

const MOVE_LABEL = 'Move to project…';

export function MoveProjectItem({ threadId, projectId }: { threadId: string; projectId: string }): ReactNode {
  if (!projectId || !canMoveThread(threadId)) return null;
  return (
    <Menu.Item className="ib-pmi" label={MOVE_LABEL} onClick={() => startThreadMove(threadId, projectId)} data-thread-move-item="">
      <Icon name="folder" size={15} />
      {MOVE_LABEL}
    </Menu.Item>
  );
}

export function ThreadMoveHost(host: ProjectWritesHost): ReactNode {
  const ask = useThreadMoveAsk();
  return ask && <MoveProjectDialog {...ask} host={host} />;
}

async function undoMove(threadId: string, from: string, host: ProjectWritesHost): Promise<void> {
  try {
    await moveThread(threadId, from);
  } catch (cause) {
    host.showToast(errorToast(cause, 'The move was not undone.'));
    return;
  }
  host.dismissToast();
  host.say('Move undone.');
  await host.refreshList(false);
}

function MoveProjectDialog({ threadId, projectId, host }: ThreadMoveAsk & { host: ProjectWritesHost }) {
  const titleId = useId();
  const descId = useId();
  const listId = useId();
  const filterRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const choices = moveProjectChoices(host.latestRef.current?.projects, threadId, projectId);
  const names = shortProjectNames(choices);
  const q = query.trim().toLowerCase();
  const shown = choices.filter((project) => {
    if (!q) return true;
    const name = (names.get(project.id) ?? project.name).toLowerCase();
    return name.includes(q) || project.name.toLowerCase().includes(q) || project.root.toLowerCase().includes(q);
  });
  const index = shown.length === 0 ? 0 : Math.min(at, shown.length - 1);
  const current = shown[index];

  useEffect(() => {
    const focus = () => filterRef.current?.focus();
    focus();
    const frame = requestAnimationFrame(focus);
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [current?.id]);

  const choose = async (project: ProjectFolder) => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    let result;
    try {
      result = await moveThread(threadId, project.id);
    } catch (cause) {
      endThreadMove();
      host.showToast(errorToast(cause, 'The thread did not move.'));
      return;
    }
    endThreadMove();
    const name = names.get(project.id) ?? project.name;
    const lead = result.moved ? `Moved to ${name}` : `Already in ${name}`;
    host.showToast({
      icon: 'check',
      lead,
      onUndo: result.moved ? () => void undoMove(threadId, result.from, host) : undefined,
    });
    host.say(`${lead}.`);
    await host.refreshList(false);
  };

  const onKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeCompositionKey(event)) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      if (shown.length === 0 || sending) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setAt((index + step + shown.length) % shown.length);
      return;
    }
    if (event.key !== 'Enter' || sending) return;
    if ((event.target as HTMLElement).closest('button')) return;
    event.preventDefault();
    event.stopPropagation();
    if (current) void choose(current);
  };

  const empty = choices.length === 0 ? 'No other project.' : 'No project matches.';

  return (
    <Modal label="Move to project" labelledBy={titleId} describedBy={descId} testId="thread-move" className="ib-tmv" onClose={endThreadMove} initialFocus="[data-thread-move-filter]" ownKeys>
      <div className="ib-tmv-body" onKeyDown={onKey} aria-busy={sending || undefined}>
        <h2 id={titleId}>Move to project</h2>
        <p className="ib-sub" id={descId}>Choose a project for this thread. You can undo the move.</p>
        <input
          ref={filterRef}
          className="ib-tmv-filter"
          data-thread-move-filter=""
          role="combobox"
          aria-label="Find a project"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={current ? `${listId}-${current.id}` : undefined}
          placeholder="Find a project"
          value={query}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            setQuery(event.target.value);
            setAt(0);
          }}
        />
        <div ref={listRef} id={listId} role="listbox" aria-label="Projects" className="ib-tmv-list" data-thread-move-list="">
          {shown.length === 0 ? (
            <p className="ib-tmv-empty" data-thread-move-empty="">{empty}</p>
          ) : shown.map((project, i) => (
            <div
              key={project.id}
              id={`${listId}-${project.id}`}
              role="option"
              aria-selected={i === index}
              className="ib-tmv-opt"
              data-thread-move-option={project.id}
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={() => { if (!sending) setAt(i); }}
              onClick={() => { if (!sending) void choose(project); }}
            >
              <span className="ib-tmv-name" dir="auto">{names.get(project.id) ?? project.name}</span>
              <span className="ib-tmv-root" dir="auto">{project.root}</span>
            </div>
          ))}
        </div>
        <div className="ib-tmv-acts">
          <button type="button" className="ib-btn" onClick={endThreadMove} data-thread-move-cancel="" disabled={sending}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
}
