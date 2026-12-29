/**
 * One simulated run: its clock, its dice, its event queue, its faults and its history.
 *
 * Everything left to chance comes from the seed, through named streams, so that dropping one operation does not
 * change the dice of the others. Time passes only between events and where the simulated machine says it does.
 */
import { AsyncResource } from "node:async_hooks";
import { createHash } from "node:crypto";

export type Dice = {
  (): number;
  /** The name it was made from, without the seed. */
  readonly label: string;
  between(low: number, high: number): number;
  int(low: number, high: number): number;
  pick<T>(from: readonly T[]): T;
  chance(p: number): boolean;
};

export function dice(name: string, label = name): Dice {
  // sfc32, seeded with a hash of the name.
  const seed = createHash("sha256").update(name).digest();
  let a = seed.readUInt32LE(0), b = seed.readUInt32LE(4), c = seed.readUInt32LE(8), d = seed.readUInt32LE(12);
  const next = () => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = ((c << 21) | (c >>> 11)) + t | 0;
    return (t >>> 0) / 4294967296;
  };
  return Object.assign(next, {
    label,
    between: (low: number, high: number) => low + next() * (high - low),
    int: (low: number, high: number) => low + Math.floor(next() * (high - low + 1)),
    pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!,
    chance: (p: number) => next() < p,
  });
}

/** Thrown out of every system call of a process that was killed, so that nothing it still runs has an effect. */
export class Killed extends Error {
  constructor() {
    super("killed");
    this.name = "Killed";
  }
}

export type Row = [when: number, who: string, op: string, detail: string];
export type Problem = { rule: string; detail: string };
type Event = { at: number; order: number; run: () => void };

/** What a run may do. `strikes` null: the seed decides which faults strike. */
export type Limits = { faults: readonly string[]; strikes: readonly string[] | null };

/** Tue Dec 1 2026, 09:00 UTC. */
const EPOCH = Date.UTC(2026, 11, 1, 9);
/** Turns of the host's event loop after each event: enough for a body read and what waits for it. */
const TURNS = 3;

export class Kernel {
  /** Milliseconds since the run began. */
  now = 0;
  readonly trace: Row[] = [];
  readonly problems: Problem[] = [];
  readonly struck: string[] = [];
  /** No fault strikes while this is set: the setup before a run and the quiet time after it. */
  calm = true;
  /** The history is complete: what is torn down after a run is no part of it. */
  ended = false;
  private readonly queue: Event[] = [];
  private order = 0;
  /** Host work (WebCrypto's threads) that has begun and not ended: no event runs before it has. */
  private abroad = 0;
  private readonly allowed: ReadonlySet<string>;
  private readonly exact: ReadonlySet<string> | null;

  constructor(readonly seed: number, limits: Limits) {
    this.allowed = new Set(limits.faults);
    this.exact = limits.strikes ? new Set(limits.strikes) : null;
  }

  wall(): number {
    return EPOCH + this.now;
  }

  stream(name: string): Dice {
    return dice(`${this.seed}/${name}`, name);
  }

  note(who: string, op: string, detail = ""): void {
    if (this.ended) return;
    this.trace.push([Math.round(this.now * 1000) / 1000, who, op, detail.replace(/\s+/g, " ").slice(0, 400)]);
  }

  problem(rule: string, detail: string): void {
    if (this.ended || this.problems.some((p) => p.rule === rule)) return; // the first one of a rule is the one to read
    this.problems.push({ rule, detail });
    this.note("rule", rule, detail);
  }

  /** Whether `fault` strikes at the place `where` names. The dice for what it does come from `stream("strike/" + id)`. */
  strikes(fault: string, where: string, rate: number, most = Infinity): string | null {
    if (this.calm || !this.allowed.has(fault)) return null;
    const id = `${fault}@${where}`;
    if (this.exact) {
      if (!this.exact.has(id)) return null;
    } else if (this.stream(`fault/${id}`)() >= rate || this.hits()[fault]! >= most) return null;
    this.struck.push(id);
    return id;
  }

  hits(): Record<string, number> {
    const hits: Record<string, number> = {};
    for (const name of this.allowed) hits[name] = 0;
    for (const id of this.struck) hits[id.slice(0, id.indexOf("@"))]! += 1;
    return hits;
  }

  /** Run `fn` after `ms`, in the async context it was scheduled from. Returns a way to take it back. */
  after(ms: number, fn: () => void): () => void {
    const event: Event = { at: this.now + Math.max(0, ms), order: this.order++, run: AsyncResource.bind(fn) };
    push(this.queue, event);
    return () => {
      event.run = nothing;
    };
  }

  sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.after(ms, resolve);
    return promise;
  }

  /** Work the host does on its own threads: its result arrives `ms` from now, however long the host took. */
  outside<T>(ms: number, work: () => Promise<T>): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    let settle = nothing;
    this.abroad += 1;
    work()
      .then((value) => { settle = () => resolve(value); }, (error) => { settle = () => reject(error); })
      .finally(() => { this.abroad -= 1; });
    this.after(ms, () => settle());
    return promise;
  }

  /** Run events until `done` or until `until`. `each` runs after every event that did something. */
  async run(until: number, each: () => void, done: () => boolean = () => false): Promise<void> {
    while (this.queue.length > 0 && this.queue[0]!.at <= until && !done()) {
      while (this.abroad > 0) await turn();
      const event = pop(this.queue);
      if (event.run === nothing) continue;
      if (event.at > this.now) this.now = event.at;
      event.run();
      for (let i = 0; i < TURNS; i++) await turn();
      each();
    }
    if (!done() && this.now < until) this.now = until;
  }

  digest(): string {
    return createHash("sha256").update(JSON.stringify([this.trace, this.problems])).digest("hex").slice(0, 16);
  }
}

function nothing(): void {}

function turn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

const before = (a: Event, b: Event) => a.at < b.at || (a.at === b.at && a.order < b.order);

function push(heap: Event[], event: Event): void {
  let i = heap.length;
  heap.push(event);
  while (i > 0) {
    const up = (i - 1) >> 1;
    if (!before(event, heap[up]!)) break;
    heap[i] = heap[up]!;
    i = up;
  }
  heap[i] = event;
}

function pop(heap: Event[]): Event {
  const top = heap[0]!;
  const last = heap.pop()!;
  if (heap.length === 0) return top;
  let i = 0;
  for (;;) {
    let down = 2 * i + 1;
    if (down >= heap.length) break;
    if (down + 1 < heap.length && before(heap[down + 1]!, heap[down]!)) down += 1;
    if (!before(heap[down]!, last)) break;
    heap[i] = heap[down]!;
    i = down;
  }
  heap[i] = last;
  return top;
}
