import type { Dispatch, SetStateAction } from 'react';
import { INBOX_PRIORITY_GROUP, INBOX_PRIORITY_LEVELS, type InboxListRow, type InboxListSection, type InboxPriorityBefore, type InboxPriorityLevel, type InboxPriorityPlace } from '@plannotator/core/inbox-types';
import { inboxApi, type ListModel } from './api';
import { drawnSection, listGroups, putRowBack, replaceHeldRow, settleThread } from './held';
import type { InboxToastModel } from './components/Toast';
import { waitsInPriority } from './priority';

interface PriorityHost {
  rowOf: (threadId: string) => InboxListRow | undefined;
  showError: (cause: unknown) => void;
  showToast: (toast: Omit<InboxToastModel, 'id'>) => void;
  dismissToast: () => void;
  afterWrite: (written?: readonly string[]) => Promise<unknown>;
  say: (text: string) => void;
  armSlide: () => void;
  setShown: Dispatch<SetStateAction<InboxListSection[] | null>>;
  shownRef: { readonly current: InboxListSection[] | null };
  routeRef: { readonly current: { thread?: string | null } };
  latestRef: { readonly current: ListModel | null };
  listCovered: () => boolean;
  /** Priority's order, sorted whole, while that view shows; any other list keeps its rows' places. */
  sortPriority: () => void;
}

export function priorityWrites({ rowOf, showError, showToast, dismissToast, afterWrite, say, armSlide, setShown, shownRef, routeRef, latestRef, listCovered, sortPriority }: PriorityHost) {
  const setPriority = async (row: Pick<InboxListRow, 'thread_id' | 'subject'>, on: boolean) => {
    const threadId = row.thread_id;
    const subject = row.subject ?? '(no subject)';
    let before: InboxPriorityBefore;
    try {
      ({ before } = await inboxApi.priority(threadId, on));
    } catch (cause) {
      showError(cause);
      return;
    }
    await afterWrite([threadId]);
    const drawnBefore = movePriorityRow(threadId);
    sortPriority();
    if (on) {
      showToast({
        icon: 'check',
        lead: 'Added to Priority',
        detail: `“${subject}”`,
        speech: `Added “${subject}” to Priority.`,
        onUndo: () => void undoPriority(threadId, before, drawnBefore, 'Removed from Priority again.'),
      });
      return;
    }
    const now = rowOf(threadId);
    const stays = now !== undefined && waitsInPriority(now);
    showToast({
      icon: 'check',
      lead: stays ? 'Back in its usual place' : 'Removed from Priority',
      detail: `“${subject}”`,
      speech: stays ? `“${subject}” is back in its usual place.` : `Removed “${subject}” from Priority.`,
      onUndo: () => void undoPriority(threadId, before, drawnBefore, 'Back in Priority.'),
    });
  };
  /**
   * The row settles where the read puts it: into or out of Priority, or (a level, a move) to its new place in it.
   * Answers the list as drawn before, for an Undo that puts it back; null when nothing moved.
   */
  const movePriorityRow = (threadId: string): InboxListSection[] | null => {
    const drawn = shownRef.current;
    if ((routeRef.current.thread && listCovered()) || !drawn || !latestRef.current || drawnSection(drawn, threadId) === null) return null;
    const groups = listGroups(latestRef.current);
    const group = drawnSection(groups, threadId);
    if (drawnSection(drawn, threadId) === group && group !== INBOX_PRIORITY_GROUP.id) return null;
    armSlide();
    setShown((current) => (current ? settleThread(current, groups, threadId) : current));
    return drawn;
  };
  const undoPriority = async (threadId: string, before: InboxPriorityBefore, drawnBefore: InboxListSection[] | null, words: string) => {
    dismissToast();
    try {
      await inboxApi.priority(threadId, { restore: before });
    } catch (cause) {
      showError(cause);
      return;
    }
    await afterWrite([threadId]);
    sortPriority();
    const now = rowOf(threadId);
    if (drawnBefore && now && !(routeRef.current.thread && listCovered()) && drawnSection(drawnBefore, threadId) !== null) {
      armSlide();
      setShown((current) => (current ? putRowBack(replaceHeldRow(current, now), drawnBefore, threadId) : current));
    } else movePriorityRow(threadId);
    say(words);
  };
  /** Archive's Undo (archiveWrites.ts, the picks', Combine's): the add back with its first time, at its level and place. */
  const restorePriority = async (threadId: string, priority: InboxListRow['priority']) => {
    if (!priority?.person) return;
    try {
      await inboxApi.priority(threadId, { restore: { at: priority.at, off_at: null, level: priority.level ?? null, rank: priority.rank ?? null } });
    } catch (cause) {
      showError(cause);
      return;
    }
    await afterWrite([threadId]);
    movePriorityRow(threadId);
  };
  /**
   * A level's write or a move's, then its toast with an Undo that writes `before` back (the add's level and place in
   * it; none when the write added the thread).
   */
  const placeWrite = async (threadId: string, change: { level: InboxPriorityLevel } | { place: InboxPriorityPlace }, toast: { lead: string; detail?: string; speech: string; undone: string }) => {
    let before: InboxPriorityBefore;
    try {
      ({ before } = await inboxApi.priority(threadId, change));
    } catch (cause) {
      showError(cause);
      return;
    }
    await afterWrite([threadId]);
    movePriorityRow(threadId);
    sortPriority();
    showToast({
      icon: 'check',
      lead: toast.lead,
      ...(toast.detail ? { detail: toast.detail } : {}),
      speech: toast.speech,
      onUndo: () =>
        void (async () => {
          dismissToast();
          try {
            await inboxApi.priority(threadId, { restore: before });
          } catch (cause) {
            showError(cause);
            return;
          }
          await afterWrite([threadId]);
          movePriorityRow(threadId);
          sortPriority();
          say(toast.undone);
        })(),
    });
  };
  /** Set the thread's level (P0 to P3): last in that level; a thread not in Priority is added there. */
  const setPriorityLevel = (row: Pick<InboxListRow, 'thread_id' | 'subject'>, level: InboxPriorityLevel) => {
    const words = INBOX_PRIORITY_LEVELS[level]!;
    const subject = row.subject ?? '(no subject)';
    return placeWrite(row.thread_id, { level }, { lead: `Priority ${words.short} · ${words.name}`, detail: `“${subject}”`, speech: `Set “${subject}” to ${words.short}, ${words.name}.`, undone: 'Priority level put back.' });
  };
  /** Move up or Move down in Priority, or a drag there: just before or after another thread in Priority (`place`), taking
   *  its level. Up or down is where that thread is drawn against this one: a drag up that lands after a row is still up. */
  const movePriority = (row: Pick<InboxListRow, 'thread_id'>, place: InboxPriorityPlace) => {
    const anchor = 'before' in place ? place.before : place.after;
    const drawn = shownRef.current?.find((section) => section.id === INBOX_PRIORITY_GROUP.id)?.threads.map((r) => r.thread_id) ?? [];
    const from = drawn.indexOf(row.thread_id), to = drawn.indexOf(anchor);
    const up = from >= 0 && to >= 0 ? to < from : 'before' in place;
    const lead = up ? 'Moved up in Priority' : 'Moved down in Priority';
    return placeWrite(row.thread_id, { place }, { lead, speech: `${lead}.`, undone: 'Put back in its place.' });
  };
  return { setPriority, restorePriority, setPriorityLevel, movePriority };
}
