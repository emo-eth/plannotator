/**
 * The list's Priority view (docs/agent-guides/inbox-messages.md, "The Priority view"): the server's ranking
 * (`ListModel.ranking`, store.priorityRanking) over the rows the list holds, with the
 * person's pins first; a thread that only waits is not in it. Every word comes from a fact on the row or from what an agent wrote. Pure.
 */
import { inboxRowArchived, inboxSectionWaitsOnPerson, isInboxId, type InboxListRow, type InboxListSection, type InboxRankedThread } from '@plannotator/core/inbox-types';
import { doneRowsOf, foldedBand, WAITS_BAND } from '../held';

const WAITS: readonly string[] = ['stopped', 'holding', 'waiting'];
/** It waits on the person, a checklist step of theirs or an answer they picked and did not send too. By the row, not the held list's section: once their answer is sent, it leaves. */
const waitsHere = (row: InboxListRow): boolean => (WAITS.includes(row.section) || row.answered_not_sent || row.steps_waiting === true) && !row.snoozed && !inboxRowArchived(row);

export type PriorityEntries = ReadonlyMap<string, InboxRankedThread>;

export const entriesOf = (ranking: readonly InboxRankedThread[] | undefined): PriorityEntries => new Map((ranking ?? []).map((entry) => [entry.thread_id, entry]));

/**
 * The person's pins and an agent's add by command are always in it. `held`: the entries the list was last sorted with; a
 * thread ranked since waits behind "N new". One whose ranking ended since leaves at once, unless its question still
 * waits: then at the next whole sort, never under the pointer.
 */
export function inPriority(row: InboxListRow, now: PriorityEntries, held: PriorityEntries): boolean {
  if (row.snoozed || inboxRowArchived(row)) return false;
  return row.priority != null || (held.has(row.thread_id) && (now.has(row.thread_id) || inboxSectionWaitsOnPerson(row.section)));
}

/**
 * `held` with what the person added since, in another window or on another machine: their own doing, so each takes its
 * place at once, after the thread the server ranks above it. The rest keep theirs. The same map when they added nothing.
 */
export function withOwnAdds(held: PriorityEntries, now: PriorityEntries): PriorityEntries {
  if (![...now.values()].some((entry) => entry.added !== undefined && !held.has(entry.thread_id))) return held;
  const order = [...held];
  let at = 0;
  for (const [id, entry] of now) {
    if (held.has(id)) at = order.findIndex(([other]) => other === id) + 1;
    else if (entry.added !== undefined) order.splice(at++, 0, [id, entry]);
  }
  return new Map(order);
}

/**
 * The sections with only Priority's rows, a folded band's row in its own section, then one folded band: every other
 * thread that waits on the person (the owner, 2026-12-29).
 * A done thread is not in it, unless the person added it (since their Done, where they moved it there).
 */
export function prioritySections(sections: readonly InboxListSection[], now: PriorityEntries, held: PriorityEntries): InboxListSection[] {
  const out: InboxListSection[] = [];
  const folded: InboxListRow[] = [];
  const waits: InboxListRow[] = [];
  const done = new Set(doneRowsOf(sections));
  for (const section of sections) {
    const threads = section.threads.filter((row) => inPriority(row, now, held) && (!done.has(row) || ((now.get(row.thread_id) ?? held.get(row.thread_id))?.added ?? '') > (row.done?.marked_at ?? '')));
    // One ranked since the last sort is behind "N new", not here.
    const taken = new Set(threads);
    waits.push(...section.threads.filter((row) => !taken.has(row) && !now.has(row.thread_id) && !done.has(row) && waitsHere(row)));
    if (foldedBand(section.id)) folded.push(...threads);
    else out.push({ ...section, threads });
  }
  for (const row of folded) {
    const own = out.find((section) => section.id === row.section);
    if (own) own.threads.push(row);
    else out.push({ id: row.section, label: '', threads: [row] });
  }
  waits.sort((left, right) => right.last_at.localeCompare(left.last_at) || left.thread_id.localeCompare(right.thread_id));
  return waits.length > 0 ? [...out, { ...WAITS_BAND, threads: waits }] : out;
}

/** Something is in the Priority of the list `cut` leaves (its project, machine, agent or tag): the view on it would draw a row. */
export function anyInPriority(sections: readonly InboxListSection[], ranking: readonly InboxRankedThread[] | undefined, cut: (sections: InboxListSection[]) => InboxListSection[]): boolean {
  if (!ranking?.length) return false;
  const now = entriesOf(ranking);
  return cut(prioritySections(sections, now, now)).some((section) => !foldedBand(section.id) && section.threads.length > 0);
}

const SECTION_FIRST: Partial<Record<InboxListRow['section'], number>> = { stopped: 3, holding: 2, waiting: 1, tagged: 1 };
const LAST_MS = 9_000_000_000_000;
const digits = (n: number, width: number) => String(Math.max(0, Math.round(n))).padStart(width, '0');
const PINNED = '3';

/**
 * Each row's place as a sort key (listView.ts `flatRows` draws the highest first): the person's pins, the ranked in the
 * server's order, then what no agent ranked, the stopped first and the longest waiting before the rest. A row keeps the
 * key it was first given until the next whole sort. `oldPins`: the pins on a computer that sends no ranking.
 */
export function priorityKeys(held: PriorityEntries, oldPins: ReadonlySet<string> = new Set()): (row: InboxListRow) => string {
  const at = new Map([...held.keys()].map((id, index) => [id, index]));
  const keys = new Map<string, string>();
  return (row) => {
    let key = keys.get(row.thread_id);
    if (key === undefined) {
      const index = at.get(row.thread_id);
      if (index !== undefined) key = `${held.get(row.thread_id)!.pinned ? PINNED : '2'}${digits(999_999 - index, 14)}`;
      else if (oldPins.has(row.thread_id)) key = `${PINNED}${digits(0, 14)}`;
      else key = `1${SECTION_FIRST[row.section] ?? 0}${digits(LAST_MS - (Date.parse(waitingFrom(row)) || LAST_MS), 13)}`;
      keys.set(row.thread_id, key);
    }
    return key;
  };
}

const waitingFrom = (row: InboxListRow): string => row.waiting_since ?? row.last_agent_at ?? row.last_at;

/** What an agent named: a thread or a decision by id, an agent the list knows, or any other piece of work. */
export interface PriorityRef {
  kind: 'thread' | 'decision' | 'agent' | 'work';
  name: string | null;
  host?: string | null;
}

export interface PriorityNames {
  thread: (id: string) => string | null;
  agent: (name: string) => { name: string; host: string | null } | null;
}

function refOf(ref: string, names: PriorityNames): PriorityRef {
  const [id, key] = ref.split('/');
  if (isInboxId('msg', id)) return key ? { kind: 'decision', name: null } : { kind: 'thread', name: names.thread(id!) };
  const agent = names.agent(ref);
  return agent ? { kind: 'agent', name: agent.name, host: agent.host } : { kind: 'work', name: ref };
}

/** What a row of the view draws beyond its list row. */
export interface PriorityInfo {
  /** Null: a pin, above the ranking and unnumbered. */
  place: number | null;
  /** The pin is known to be the person's: else it says only that it is pinned. */
  yours: boolean;
  tone: 'pin' | 'stop' | 'hold' | 'rest';
  /** Null: how long it has waited (`since`). */
  lead: string | null;
  since: string;
  /** The agent's sentence, else what the thread asks unless its title says it. Null: no such line, as where only the person added it. */
  rest: string | null;
  /** The agent's sentence; null when it gave none. */
  why: string | null;
  /** The person added it. */
  added: boolean;
  /** An agent ranked it; false on a pin or an add with no item. */
  ranked: boolean;
  blocks: PriorityRef[];
  blockedBy: PriorityRef[];
  /** The place just above, for "Why here". */
  above: { title: string; lead: string } | null;
}

/** What the row, and the one below it, say of a thread only the person added. */
const ADDED = 'You added it';


const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
export const refCount = (refs: readonly PriorityRef[], kind: PriorityRef['kind']): number => refs.reduce((n, ref) => n + (ref.kind === kind ? 1 : 0), 0);

/** The count in the lead: agents when any is named, else the one kind there is, else pieces of work. */
export function blockedWords(refs: readonly PriorityRef[]): string | null {
  if (refs.length === 0) return null;
  const agents = refCount(refs, 'agent');
  if (agents > 0) return many(agents, 'agent');
  if (refs.every((ref) => ref.kind === 'thread')) return many(refs.length, 'thread');
  if (refs.every((ref) => ref.kind === 'decision')) return many(refs.length, 'decision');
  return many(refs.length, 'piece of work', 'pieces of work');
}

function askWords(row: InboxListRow): string | null {
  const { open, approvals = 0, actions = 0 } = row.questions;
  if (row.plan_waiting || (open > 0 && approvals === open)) return 'Approval needed';
  if (open === 0) return null;
  return actions === open ? 'Action needed' : 'Decision needed';
}

const oneLine = (text: string | null | undefined): string | null => text?.replace(/\s+/g, ' ').trim() || null;

export function priorityInfo(row: InboxListRow, entry: InboxRankedThread | undefined, place: number | null, title: string, names: PriorityNames): Omit<PriorityInfo, 'above'> {
  const holds = row.questions.holds_up;
  const blocks = (entry ? entry.blocks : holds).map((ref) => refOf(ref, names));
  const why = oneLine(entry?.why);
  const asked = oneLine(row.waits?.find((wait) => wait.stopped)?.stopped) ?? oneLine(row.questions.prompt);
  const fact = asked === title ? null : asked;
  const blocked = blockedWords(blocks);
  const agents = refCount(blocks, 'agent');
  const base = {
    place,
    yours: entry?.by_person === true,
    since: entry && !entry.pinned ? entry.since : waitingFrom(row),
    why,
    added: entry?.added !== undefined,
    ranked: entry !== undefined && entry.urgency !== null,
    blocks,
    blockedBy: (entry?.blocked_by ?? []).map((ref) => refOf(ref, names)),
    rest: why ?? fact,
  };
  if (place === null) return { ...base, tone: 'pin', lead: base.yours ? 'Pinned by you' : 'Pinned' };
  if (row.questions.stopped) return { ...base, tone: 'stop', lead: blocked ? `Stopped — blocks ${blocked}` : 'Stopped' };
  const pressing = agents > 0 || entry?.urgency === 'urgent' || entry?.urgency === 'high';
  if (entry?.added !== undefined && !why && !blocked && !pressing) return { ...base, tone: 'rest', lead: ADDED, rest: null };
  if (!base.ranked) {
    if (holds.length > 0) return { ...base, tone: 'rest', lead: askWords(row) ?? 'Decision needed', rest: `holds up ${holds.join(', ')}` };
    return { ...base, tone: 'rest', lead: askWords(row) ?? (!inboxSectionWaitsOnPerson(row.section) ? 'Added to Priority' : null) };
  }
  const lead = !blocked ? askWords(row) : agents === 1 ? '1 agent waiting' : `Blocks ${blocked}`;
  return { ...base, tone: pressing ? 'hold' : 'rest', lead };
}

/** Every row's info, by thread, numbered in the order the list draws them. */
export function priorityInfos(sections: readonly InboxListSection[], key: (row: InboxListRow) => string, entryOf: (threadId: string) => InboxRankedThread | undefined, titleOf: (row: InboxListRow) => string, names: PriorityNames): Map<string, PriorityInfo> {
  const rows = sections.flatMap((section) => (foldedBand(section.id) ? [] : section.threads).map((row) => ({ row, key: key(row) })));
  rows.sort((a, b) => b.key.localeCompare(a.key) || a.row.thread_id.localeCompare(b.row.thread_id));
  const out = new Map<string, PriorityInfo>();
  let place = 0;
  let above: PriorityInfo['above'] = null;
  for (const { row, key: at } of rows) {
    const pinned = at.startsWith(PINNED);
    const title = titleOf(row);
    const info: PriorityInfo = { ...priorityInfo(row, entryOf(row.thread_id), pinned ? null : ++place, title, names), above };
    out.set(row.thread_id, info);
    above = !pinned && info.lead ? { title, lead: info.lead } : null;
  }
  return out;
}

export const samePriorityInfo = (a: PriorityInfo | undefined, b: PriorityInfo | undefined): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);
