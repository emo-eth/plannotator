/**
 * Mark finished, Mark rejected, Mark working, Mark stalled and Clear state (GRO-509) from a row's menu and the open
 * thread's ⋯: the write, the list read after it (as Archive's), and the toast with Undo, which puts the mark and the
 * archive back exactly as the server said they were (`before`). Finished and rejected archive the thread, working and
 * stalled bring it back: the server does that, the window only reads the list again. Errors go through `showError`.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef } from 'react';
import type { InboxListRow } from '@plannotator/core/inbox-types';
import { inboxApi } from '../../api';
import { LIFECYCLE_ACTS, type LifecycleAct, type LifecycleHost } from '../../lifecycleMenu';
import { inboxKeys } from '../keys';

export interface LifecycleApp {
  rowOf: (threadId: string) => InboxListRow | null;
  showToast: (toast: { icon: 'check'; lead: string; detail: string; speech: string; onUndo: () => void }) => void;
  showError: (cause: unknown) => void;
  afterWrite: (written?: readonly string[]) => Promise<unknown>;
  say: (text: string) => void;
}

const subjectOf = (row: Pick<InboxListRow, 'subject'>) => `“${row.subject ?? '(no subject)'}”`;

export function useLifecycleHost(app: LifecycleApp): LifecycleHost {
  const client = useQueryClient();
  const latest = useRef(app);
  latest.current = app;
  return useMemo<LifecycleHost>(() => {
    /** The list and the Finished and Rejected tabs' archived rows read again: a mark moves a thread between them. */
    const settle = async (threadId: string) => {
      void client.invalidateQueries({ queryKey: inboxKeys.archivedAll() });
      await latest.current.afterWrite([threadId]);
    };
    const mark = async (row: Pick<InboxListRow, 'thread_id' | 'subject'>, act: LifecycleAct) => {
      const { state, lead } = LIFECYCLE_ACTS[act];
      let before;
      try {
        ({ before } = await inboxApi.lifecycle(row.thread_id, { state }));
      } catch (cause) {
        latest.current.showError(cause);
        return;
      }
      await settle(row.thread_id);
      latest.current.showToast({
        icon: 'check',
        lead,
        detail: subjectOf(row),
        speech: `${lead}. ${subjectOf(row)}`,
        onUndo: () =>
          void inboxApi
            .lifecycle(row.thread_id, { restore: before })
            .then(() => settle(row.thread_id))
            .then(() => latest.current.say('State restored.'))
            .catch((cause) => latest.current.showError(cause)),
      });
    };
    return { rowOf: (threadId) => latest.current.rowOf(threadId), mark };
  }, [client]);
}
