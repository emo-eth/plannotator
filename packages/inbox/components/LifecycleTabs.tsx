/**
 * The state tabs above the list (GRO-509): Needs you | Working | Stalled | Finished | Rejected | All. One row, a roving
 * tabindex (← → Home End move between the tabs and choose the one they land on). Needs you, Working, Stalled and All
 * show how many live rows they hold; Finished and Rejected show no count, but the open one shows how many archived
 * rows the server holds once it has answered. See lifecycleView.ts for what each tab holds.
 */
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { formatCount } from '../format';
import { LIFECYCLE_TABS, LIFECYCLE_TAB_LABELS, isArchivedTab, type LifecycleCounts, type LifecycleTab } from '../lifecycleView';

interface Props {
  tab: LifecycleTab;
  counts: LifecycleCounts;
  /** The archived read's total while Finished or Rejected is open, once it has answered. */
  archivedTotal: number | null;
  onChange: (tab: LifecycleTab) => void;
}

export function LifecycleTabs({ tab, counts, archivedTotal, onChange }: Props) {
  const list = useRef<HTMLDivElement>(null);
  // The row scrolls sideways when the list is narrow (inbox.css `.ib-lct`): bring the chosen tab into view, so a kept
  // choice (the cookie) of Rejected or All is never hidden past the edge on load.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-lifecycle-tab="${tab}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab]);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const at = LIFECYCLE_TABS.indexOf(tab);
    const next = event.key === 'ArrowRight' ? (at + 1) % LIFECYCLE_TABS.length : event.key === 'ArrowLeft' ? (at + LIFECYCLE_TABS.length - 1) % LIFECYCLE_TABS.length : event.key === 'Home' ? 0 : event.key === 'End' ? LIFECYCLE_TABS.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    onChange(LIFECYCLE_TABS[next]!);
    list.current?.querySelector<HTMLElement>(`[data-lifecycle-tab="${LIFECYCLE_TABS[next]}"]`)?.focus();
  };
  return (
    <div ref={list} className="ib-lct" role="tablist" aria-label="Thread state" data-lifecycle-tabs="" onKeyDown={move}>
      {LIFECYCLE_TABS.map((id) => {
        const count = isArchivedTab(id) ? (id === tab ? archivedTotal : null) : counts[id];
        return (
          <button key={id} type="button" role="tab" className="ib-lct-b" aria-selected={id === tab} tabIndex={id === tab ? 0 : -1} data-lifecycle-tab={id} onClick={() => onChange(id)}>
            {LIFECYCLE_TAB_LABELS[id]}
            {count !== null && <span className="ib-n">{formatCount(count)}</span>}
          </button>
        );
      })}
    </div>
  );
}
