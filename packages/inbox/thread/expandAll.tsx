import type { Dispatch, SetStateAction } from 'react';
import type { InboxMessage } from '@plannotator/core/inbox-types';
import { Tip } from '../components/Tip';
import { lastNonNote } from '../folding';
import { Icon } from '../icons';
import { perfInteraction } from '../perfMarks';
import { NO_IDS, type FoldState } from './helpers';
import { openOrder, type useOpenAll } from './openAll';

interface ExpandAllHost {
  messages: readonly InboxMessage[];
  threadId: string;
  allOpen: boolean;
  fold: FoldState;
  hiddenNow: ReadonlySet<string>;
  headerOpen: ReadonlySet<string>;
  openAll: ReturnType<typeof useOpenAll>;
  keepTop: () => string | null;
  setFoldState: Dispatch<SetStateAction<FoldState | null>>;
  setHeaderFiles: (open: { threadId: string; open: ReadonlySet<string> }) => void;
  setEarlierShownIn: (threadId: string) => void;
  announce: (words: string) => void;
}

/** The thread bar's Expand all, or Fold all once every message is open. */
export function expandOrFold({ messages, threadId, allOpen, fold, hiddenNow, headerOpen, openAll, keepTop, setFoldState, setHeaderFiles, setEarlierShownIn, announce }: ExpandAllHost): void {
  perfInteraction('expand-all', messages.length);
  const at = keepTop();
  if (allOpen) {
    openAll.stop();
    const last = messages[messages.length - 1]!;
    // The last real message stays open with it when notes trail it (it carries the reply's line).
    const lastReal = lastNonNote(messages);
    setFoldState((current) => (current ? { ...current, folded: new Set(messages.filter((m) => m !== last && m !== lastReal).map((m) => m.id)), shown: current.hidden.map(() => 0), stepped: NO_IDS } : current));
    setHeaderFiles({ threadId, open: new Set([...headerOpen].filter((id) => id === last.id)) });
    announce('Earlier messages folded');
  } else {
    openAll.start(openOrder(messages.map((m) => m.id), new Set([...fold.folded, ...hiddenNow]), at), new Set([...fold.folded].filter((id) => !hiddenNow.has(id))));
    setFoldState((current) => (current ? { ...current, folded: new Set(), shown: current.hidden.map((ids) => ids.length), stepped: NO_IDS } : current));
    setEarlierShownIn(threadId);
    announce(`All ${messages.length} messages open`);
  }
}

export function ExpandAllButton({ allOpen, onPress }: { allOpen: boolean; onPress: () => void }) {
  const words = allOpen ? 'Fold the earlier messages' : 'Expand all messages';
  return (
    <Tip content={words}>
      <button type="button" className="ib-iconbtn" data-expand-all="" onClick={onPress} aria-label={words}>
        <Icon name={allOpen ? 'fold' : 'unfold'} size={16} />
      </button>
    </Tip>
  );
}
