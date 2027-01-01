/** The Priority view as the list reads it while on (app/useListView.ts), as Recent activity's `useRecentActivity`. */
import { useMemo, useRef } from 'react';
import { inboxHostName, type InboxLinkedMark, type InboxListRow, type InboxListSection, type InboxRankedThread } from '@plannotator/core/inbox-types';
import type { ListSort } from '../listView';
import type { MachinesModel } from '../machines';
import { useSessionLabels, type SessionLabels } from '../sessionLabels';
import { titleOf } from '../components/rowParts';
import { noticeLatest } from '../archiveLeave';
import { anyInPriority, entriesOf, inPriority, priorityInfos, priorityKeys, prioritySections, withOwnAdds, type PriorityInfo, type PriorityNames } from './model';

const RANKING_MARK: InboxLinkedMark = 'ranking';

export interface PriorityView {
  sort: ListSort;
  /** Only the rows Priority draws; `live`: of the latest read, the threads ranked since the last sort too ("N new"). */
  sections: (sections: InboxListSection[], live: boolean) => InboxListSection[];
  holds: (row: InboxListRow) => boolean;
  infos: (sections: readonly InboxListSection[]) => ReadonlyMap<string, PriorityInfo>;
}

export function usePriorityView(on: boolean, ranking: readonly InboxRankedThread[] | undefined, listSort: ListSort, rows: ReadonlyMap<string, InboxListRow>, machines: MachinesModel): PriorityView | null {
  const labels = useSessionLabels();
  const now = useMemo(() => entriesOf(on ? ranking : undefined), [on, ranking]);
  // The order holds until the list is sorted whole, or until the person pins or unpins: that is their own act.
  // A pin on a computer that sends no ranking (0.29.51 and before) is on its row alone.
  const old = useMemo(() => new Set(machines.linked.filter((machine) => !machine.marks?.includes(RANKING_MARK)).map((machine) => machine.id)), [machines]);
  const oldPins = useMemo(() => new Set(on && old.size > 0 ? [...rows.values()].flatMap((row) => (row.priority?.person && row.machine && old.has(row.machine) ? [row.thread_id] : [])) : []), [on, old, rows]);
  const pins = on ? [...[...now.values()].flatMap((entry) => (entry.pinned ? [entry.thread_id] : [])), ...oldPins].sort().join(' ') : '';
  // The order holds until the list is sorted whole, or until the person pins or unpins: that is their own act.
  // What the person adds meanwhile, in another window or machine, takes its place in it.
  const sort = `${on} ${ranking === undefined} ${listSort.epoch} ${pins}`;
  const drawn = useRef({ sort: '', entries: now });
  const held = useMemo(() => {
    const entries = drawn.current.sort === sort ? withOwnAdds(drawn.current.entries, now) : now;
    drawn.current = { sort, entries };
    return entries;
  }, [sort, now]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const key = useMemo(() => (on ? priorityKeys(held, oldPins) : null), [on, held, pins]);
  const names = useMemo<PriorityNames>(() => {
    let agents: ReturnType<typeof agentsOf> | null = null;
    return {
      thread: (id) => (rows.has(id) ? titleOf(rows.get(id)!) : null),
      // Read once an entry names something that is no thread, never on a plain list read.
      agent: (name) => (agents ??= agentsOf(rows.values(), labels)).get(name) ?? agents.get(name.toLowerCase()) ?? null,
    };
  }, [rows, labels]);
  return useMemo(
    () =>
      key
        ? {
            sort: { ...listSort, by: key },
            sections: (sections, live) => prioritySections(sections, now, live ? now : held),
            holds: (row) => inPriority(row, now, held),
            infos: (sections) => priorityInfos(sections, key, (id) => now.get(id) ?? held.get(id), titleOf, names),
          }
        : null,
    [key, listSort, now, held, names],
  );
}

/** Something is in this list's Priority as of the latest read, a thread behind "N new" too; one archived here is out at once. */
export function useInPriority(latest: InboxListSection[], leaving: ReadonlySet<string> | undefined, ranking: readonly InboxRankedThread[] | undefined, cut: (sections: InboxListSection[]) => InboxListSection[]): boolean {
  return useMemo(() => anyInPriority(noticeLatest(latest, leaving), ranking, cut), [latest, leaving, ranking, cut]);
}

/** Every agent the list knows, by session id and by its name. */
function agentsOf(rows: Iterable<InboxListRow>, labels: SessionLabels): Map<string, { name: string; host: string | null }> {
  const agents = new Map<string, { name: string; host: string | null }>();
  for (const row of rows) {
    const author = row.author.kind === 'agent' ? row.author : null;
    for (const who of [author, row.addressee, ...(row.participants ?? [])]) {
      if (!who?.session) continue;
      const host = who.host ?? null;
      const label = labels[who.session];
      agents.set(who.session, { name: label ?? ('name' in who ? who.name : null) ?? (host ? inboxHostName(host) : 'An agent'), host });
      if (label) agents.set(label.toLowerCase(), { name: label, host });
    }
  }
  return agents;
}
