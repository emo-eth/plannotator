import { useId } from 'react';
import { formatCount } from '../format';
import { Tooltip } from '@plannotator/ui/components/Tooltip';
import { Icon } from '../icons';
import type { OpenQuestion } from '../openQuestions';

/** The questions the dock lists: open and not yet picked. A pick (saved or still saving) answers it, so it leaves. */
export function dockQuestions(questions: readonly OpenQuestion[]): OpenQuestion[] {
  return questions.filter((q) => !q.picked);
}

export interface ActionItemsDockProps {
  /** The thread's open questions in thread order (`threadOpenQuestions`). */
  questions: readonly OpenQuestion[];
  /** Takes the person to the question's card in its message, and rings it. */
  onJump: (question: OpenQuestion) => void;
}

/**
 * Open action items (GRO-508): every unanswered `:::question` of the thread, oldest first, in a short list above
 * the composer. Each row names the prompt and jumps to its card. No open question: nothing is drawn.
 */
export function ActionItemsDock({ questions, onJump }: ActionItemsDockProps) {
  const headingId = useId();
  const open = dockQuestions(questions);
  if (open.length === 0) return null;
  return (
    <section className="ib-aidock" aria-labelledby={headingId} data-action-items-dock="">
      <h3 className="ib-aidock-h" id={headingId}>
        Open action items <span className="ib-aidock-n">{formatCount(open.length)}</span>
      </h3>
      <ul className="ib-aidock-list" data-action-items-list="">
        {open.map((q) => (
          <li key={q.id} className="ib-aidock-row" data-action-item={q.id}>
            <Tooltip content={q.prompt} wide>
              <span className="ib-aidock-p">{q.prompt}</span>
            </Tooltip>
            <button type="button" className="ib-btn ib-ghost ib-aidock-jump" onClick={() => onJump(q)} aria-label={`Jump to: ${q.prompt}`} data-action-item-jump="">
              Jump
              <Icon name="arrowUp" size={13} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
