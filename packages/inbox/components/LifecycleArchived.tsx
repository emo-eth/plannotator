/**
 * The Finished and Rejected tabs' rows (GRO-509): the archived route read with `?lifecycle=`, drawn open in one group
 * with the list's own rows (their Unarchive kept as the Archived group has it: hover action, menu, a swipe on a
 * phone). The same reads and limits as the Archived group (data/queries/archived.ts): 20 rows, "Show 20 more", up to
 * 100, past which it points to Search. The live groups are not drawn on these tabs.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { InboxListGroupId, InboxListRow } from '@plannotator/core/inbox-types';
import type { ArchivedGroupHost } from '../data/actions/archivedGroup';
import { ARCHIVED_MOST, ARCHIVED_STEP, useArchivedPage } from '../data/queries/archived';
import { errorText, INBOX_UNREACHABLE } from '../toastError';
import { formatCount } from '../format';
import { LIFECYCLE_TAB_LABELS, LIFECYCLE_EMPTY } from '../lifecycleView';
import { InArchivedGroup } from './ArchivedGroup';
import { SwipeToUnarchive } from './SwipeToUnarchive';

const NONE: readonly InboxListRow[] = [];

interface Props {
  lifecycle: 'finished' | 'rejected';
  host: ArchivedGroupHost;
  renderRow: (row: InboxListRow, drawn: InboxListGroupId) => ReactNode;
  /** The rows drawn, as they change; none once the tab closes (the list's picks read them). */
  onRows?: (rows: readonly InboxListRow[]) => void;
  /** The server's count for this tab once it has answered; null while it has not, and once the tab closes. */
  onTotal?: (total: number | null) => void;
  phone: boolean;
  onSearch?: (opener: HTMLElement) => void;
}

export function LifecycleArchived({ lifecycle, host, renderRow, onRows, onTotal, phone, onSearch }: Props) {
  const [count, setCount] = useState(ARCHIVED_STEP);
  // The list's filters dropped a row: read up to the most at once, so the rows shown are still 20.
  const [wide, setWide] = useState(false);
  const { page, partial, failed } = useArchivedPage({ project: host.project, merged: host.merged, limit: (wide ? ARCHIVED_MOST : count) + 1, lifecycle });
  const rows = page?.threads ?? NONE;
  const kept = useMemo(() => host.filter(rows), [host, rows]);
  const dropped = kept.length < rows.length;
  useEffect(() => {
    if (dropped) setWide(true);
  }, [dropped]);
  // The row as the Archived group draws it: its time is when it was archived, and nothing of a delivery or a snooze.
  const shown = useMemo(() => kept.slice(0, count).map((row) => ({ ...row, last_at: row.resolved_at ?? row.last_at, delivery: null, snooze_back: null, snoozed: null })), [kept, count]);
  useEffect(() => onRows?.(shown), [onRows, shown]);
  useEffect(() => () => onRows?.(NONE), [onRows]);
  const total = page && !partial ? page.total : null;
  useEffect(() => onTotal?.(total), [onTotal, total]);
  useEffect(() => () => onTotal?.(null), [onTotal]);
  const more = count < ARCHIVED_MOST && kept.length > count;
  const past = count >= ARCHIVED_MOST && (kept.length > ARCHIVED_MOST || (page?.total ?? 0) > rows.length);
  return (
    <div className="ib-group" data-section-id="archived" data-lifecycle-archived={lifecycle} role="group" aria-label={LIFECYCLE_TAB_LABELS[lifecycle]}>
      <div className="ib-band">
        {LIFECYCLE_TAB_LABELS[lifecycle]}{' '}
        {total !== null && <span className="ib-n">{formatCount(total)}</span>}
      </div>
      <InArchivedGroup.Provider value={true}>
        {shown.map((row) =>
          phone ? (
            <SwipeToUnarchive key={row.thread_id} row={row} onUnarchive={host.unarchive}>
              {renderRow(row, 'archived')}
            </SwipeToUnarchive>
          ) : (
            renderRow(row, 'archived')
          ),
        )}
      </InArchivedGroup.Provider>
      {page && !partial && kept.length === 0 && (
        <p className="ib-arcg-line" data-lifecycle-empty="">
          {LIFECYCLE_EMPTY[lifecycle]}
        </p>
      )}
      {failed !== null && (
        <p className="ib-arcg-line" role="alert">
          {errorText(failed, INBOX_UNREACHABLE)}
        </p>
      )}
      {more && (
        <button type="button" className="ib-arcg-more" data-archived-more="" onClick={() => setCount(Math.min(ARCHIVED_MOST, count + ARCHIVED_STEP))}>
          Show 20 more
        </button>
      )}
      {past && (
        <p className="ib-arcg-line" data-archived-past="">
          Older ones are in{' '}
          <button type="button" className="ib-arcg-search" onClick={(event) => onSearch?.(event.currentTarget)} disabled={!onSearch}>
            Search
          </button>
          .
        </p>
      )}
    </div>
  );
}
