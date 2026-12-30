/**
 * Run the Inbox simulation over seeds, replay a seed or a trace, and shrink a failure to what it needs.
 *
 * Every run writes a trace: a header line that says how to run it again (seed, faults, operations, the exact strikes),
 * then its history, one row a line. Workers are processes of their own, so a sweep uses every core.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { FAULTS, KNOWN, type Run, simulate } from "./inbox";
import { dice, type Kernel, type Problem, type Row } from "./kernel";
import { bundle, compile, type Evaluate } from "./machine";

const USAGE = `just sim                          2,000 seeds
just sim --count 15000            more seeds
just sim --start 5000             from another first seed
just sim --minutes 30             sweep for this long instead of a count
just sim --seed 24                run one seed, print its history, shrink its failures
just sim --faults crash           only these faults (or: none, all), in a sweep or with --seed
just sim --wrangler               with \`inboxWrangler\` on, against a fake Wrangler; also with --seed
just sim --replay <trace>         run a trace again and compare it byte for byte

--quiet     with --seed or --replay: only the verdict, not the history
--workers   processes of a sweep (default: one for each core)
--traces    folder for the traces (default: sim/traces)
--json      also write the results of a sweep to this file
faults: ${FAULTS.join(", ")}`;
const CHUNK = 10;
/** Runs that shrinking one failure may take. */
const SHRINK_RUNS = 400;

type Code = { evaluate: Evaluate; hash: string };
type Header = Run & { sim: "inbox"; code: string; history: string; problems: Problem[] };
type Outcome = { kernel: Kernel; ops: number[] };
type Found = Problem & { seed: number };
type Job = { first: number; count: number } | { shrink: number; rule: string; whole: boolean };
type Done = { seeds: number; hits: Record<string, number>; found: Found[] } | { rule: string; trace: string };
type SetUp = { text: string; hash: string; traces: string; faults: string[] | null; wrangler: boolean };
type ToWorker = SetUp | Job;
type FromWorker = { ready: true } | { done: Done } | { failed: string };

/** Which faults a seed may use. Few at a time finds more than all at once. */
export function faultsFor(seed: number): string[] {
  const chance = dice(`${seed}/faults`);
  const style = chance();
  if (style < 0.1) return [];
  if (style < 0.35) return [chance.pick(FAULTS)];
  return FAULTS.filter(() => chance.chance(0.35));
}

/** `faults` null: the seed's own. */
const whole = (seed: number, { faults, wrangler }: Pick<SetUp, "faults" | "wrangler">): Run => ({ seed, faults: faults ?? faultsFor(seed), ops: null, strikes: null, until: null, wrangler });

let running: Kernel | null = null;
process.on("unhandledRejection", (error) => {
  // What a killed process still had under way ends like this. Anything else would have ended a real Inbox.
  if (error instanceof Error && error.name === "Killed") return;
  if (!running) throw error;
  running.problem("server-error", `an error nobody caught: ${error}`);
});

async function play(run: Run, code: Code): Promise<Outcome> {
  try {
    return await simulate(run, code.evaluate, (kernel) => { running = kernel; });
  } catch (error) {
    throw new Error(`the harness itself failed; ${command(run)}: ${error instanceof Error ? error.stack : error}`);
  } finally {
    running = null;
  }
}

function traceOf(run: Run, { kernel, ops }: Outcome, code: Code): string {
  const header: Header = { sim: "inbox", code: code.hash, seed: run.seed, faults: run.faults, ops, strikes: kernel.struck, until: run.until, wrangler: run.wrangler, history: kernel.digest(), problems: kernel.problems };
  return [header, ...kernel.trace].map((line) => `${JSON.stringify(line)}\n`).join("");
}

function save(folder: string, name: string, text: string): string {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, text);
  return relative(process.cwd(), path);
}

const command = ({ seed, faults, wrangler }: Run) => `just sim --seed ${seed} --faults ${faults.join(",") || "none"}${wrangler ? " --wrangler" : ""}`;

/** The smallest part of `all` that still `breaks`, by leaving out halves, then quarters, down to single ones. */
async function fewer<T>(all: readonly T[], breaks: (some: T[]) => Promise<boolean>): Promise<T[]> {
  let kept = [...all];
  for (let size = Math.ceil(kept.length / 2); size > 0; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let at = 0; at < kept.length;) {
      const rest = kept.toSpliced(at, size);
      if (await breaks(rest)) kept = rest;
      else at += size;
    }
  }
  return kept;
}

/** Leave out every fault, operation and strike that the failure does not need. `whole` false: only the faults. */
async function shrink(from: Run, rule: string, code: Code, whole = true): Promise<{ run: Run; outcome: Outcome }> {
  const run: Run = { ...from, until: rule };
  let best = { run, outcome: await play(run, code) };
  let left = SHRINK_RUNS;
  const attempt = async (next: Run): Promise<boolean> => {
    if (left-- <= 0) return false;
    const outcome = await play(next, code);
    if (!outcome.kernel.problems.some((problem) => problem.rule === rule)) return false;
    best = { run: next, outcome };
    return true;
  };
  for (const name of run.faults) await attempt({ ...best.run, faults: best.run.faults.filter((one) => one !== name) });
  if (!whole) return best;
  for (let size = Infinity; ;) {
    const { struck } = best.outcome.kernel;
    if (best.outcome.ops.length + struck.length >= size) break;
    size = best.outcome.ops.length + struck.length;
    // With fewer operations a strike may mean another place, so let the seed choose its strikes again before fixing them.
    if (best.run.strikes === null) await fewer(best.outcome.ops, (ops) => attempt({ ...best.run, ops }));
    await attempt({ ...best.run, ops: best.outcome.ops, strikes: best.outcome.kernel.struck });
    await fewer(best.outcome.kernel.struck, (strikes) => attempt({ ...best.run, strikes }));
    await fewer(best.outcome.ops, (ops) => attempt({ ...best.run, ops }));
  }
  const used = best.run.faults.filter((name) => best.outcome.kernel.struck.some((id) => id.startsWith(`${name}@`)));
  await attempt({ ...best.run, faults: used });
  return best;
}

async function smallest(run: Run, rule: string, code: Code, traces: string): Promise<string> {
  const { run: least, outcome } = await shrink(run, rule, code);
  return save(traces, `seed-${run.seed}.${rule}.jsonl`, traceOf(least, outcome, code));
}

// ---- One run

function show(rows: readonly Row[]): void {
  for (const [when, who, op, detail] of rows) console.log(`${(when / 1000).toFixed(4).padStart(10)}  ${who.padEnd(8)} ${op.padEnd(13)} ${detail}`.slice(0, 240));
  console.log();
}

function verdict(problems: readonly Problem[]): number {
  for (const { rule, detail } of problems) console.log(`${rule in KNOWN ? "KNOWN" : "FAIL"} ${rule}: ${detail}`);
  if (problems.length === 0) console.log("ok");
  return problems.some(({ rule }) => !(rule in KNOWN)) ? 1 : 0;
}

const struckBy = (kernel: Kernel) => Object.entries(kernel.hits()).filter(([, count]) => count > 0).map(([name, count]) => `${name} ${count}`).join(", ") || "none";

async function one(run: Run, code: Code, quiet: boolean, traces: string): Promise<number> {
  const [first, again] = [await play(run, code), await play(run, code)];
  const { kernel } = first;
  if (!quiet) show(kernel.trace);
  console.log(`seed ${run.seed}  faults allowed: ${run.faults.join(", ") || "none"}  struck: ${struckBy(kernel)}`);
  console.log(`history ${kernel.digest()}, second run ${again.kernel.digest()}`);
  console.log(`trace ${save(traces, `seed-${run.seed}.jsonl`, traceOf(run, first, code))}`);
  if (kernel.digest() !== again.kernel.digest()) {
    console.log("NOT DETERMINISTIC: the same seed gave two histories");
    return 2;
  }
  const code_ = verdict(kernel.problems);
  for (const { rule } of kernel.problems) console.log(`  smallest: just sim --replay ${await smallest(run, rule, code, traces)}`);
  return code_;
}

async function replay(path: string, code: Code, quiet: boolean): Promise<number> {
  const text = readFileSync(path, "utf8");
  const header = JSON.parse(text.slice(0, text.indexOf("\n"))) as Header;
  if (header.sim !== "inbox") throw new Error(`${path} is not a trace of this simulation`);
  const run: Run = { seed: header.seed, faults: header.faults, ops: header.ops, strikes: header.strikes, until: header.until, wrangler: header.wrangler };
  const outcome = await play(run, code);
  const { kernel } = outcome;
  if (!quiet) show(kernel.trace);
  console.log(`seed ${run.seed}  operations: ${outcome.ops.length}  struck: ${struckBy(kernel)}`);
  const now = traceOf(run, outcome, code);
  if (now === text) console.log(`history ${kernel.digest()}, the same as in the trace, byte for byte`);
  else {
    const [was, is] = [text.split("\n"), now.split("\n")];
    const at = was.findIndex((line, index) => index > 0 && line !== is[index]);
    console.log(`history ${kernel.digest()}, the trace has ${header.history}`);
    if (at > 0) console.log(`first difference, line ${at + 1}:\n  trace ${was[at]!.slice(0, 220)}\n  now   ${(is[at] ?? "").slice(0, 220)}`);
    if (header.code !== code.hash) console.log("The code has changed since this trace was written.");
    else {
      console.log("NOT DETERMINISTIC: the same code and trace gave two histories");
      return 2;
    }
  }
  return verdict(kernel.problems);
}

// ---- A sweep

async function work(job: Job, code: Code, setUp: SetUp): Promise<Done> {
  const { traces } = setUp;
  if ("shrink" in job) {
    if (job.whole) return { rule: job.rule, trace: `just sim --replay ${await smallest(whole(job.shrink, setUp), job.rule, code, traces)}` };
    const { run } = await shrink(whole(job.shrink, setUp), job.rule, code, false);
    return { rule: job.rule, trace: command(run) };
  }
  const done = { seeds: job.count, hits: {} as Record<string, number>, found: [] as Found[] };
  for (let seed = job.first; seed < job.first + job.count; seed++) {
    const run = whole(seed, setUp);
    const outcome = await play(run, code);
    save(traces, `seed-${seed}.jsonl`, traceOf(run, outcome, code));
    for (const [name, count] of Object.entries(outcome.kernel.hits())) done.hits[name] = (done.hits[name] ?? 0) + count;
    done.found.push(...outcome.kernel.problems.map((problem) => ({ seed, ...problem })));
  }
  return done;
}

/** The other side of `pool`: one process that does the jobs it is sent. */
function worker(): void {
  let code: Code, setUp: SetUp;
  const say = (message: FromWorker) => process.send!(message);
  process.on("disconnect", () => process.exit(0));
  process.on("message", (message: ToWorker) => {
    if ("text" in message) {
      code = { evaluate: compile(message.text), hash: message.hash };
      setUp = message;
      say({ ready: true });
    } else {
      work(message, code, setUp).then((done) => say({ done }), (error: unknown) => say({ failed: String(error instanceof Error ? error.message : error) }));
    }
  });
}

/** Do `jobs` on `count` processes. */
async function pool(count: number, setUp: SetUp, jobs: Iterator<Job>, take: (done: Done) => void): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let busy = count;
  const workers = Array.from({ length: count }, () => {
    const child = Bun.spawn([process.execPath, import.meta.path, "--worker"], {
      stdio: ["ignore", "inherit", "inherit"],
      ipc(message: FromWorker) {
        if ("failed" in message) return reject(new Error(message.failed));
        if ("done" in message) take(message.done);
        const next = jobs.next();
        if (!next.done) child.send(next.value);
        else if (--busy === 0) resolve();
      },
      onExit(_child, status) {
        if (busy > 0) reject(new Error(`a worker ended with status ${status}`));
      },
    });
    child.send(setUp);
    return child;
  });
  try {
    await promise;
  } finally {
    busy = 0;
    for (const child of workers) child.kill();
  }
}

type Sweep = { start: number; count: number | null; minutes: number | null; workers: number; json: string | null };

async function sweep({ start, count, minutes, workers, json }: Sweep, setUp: SetUp): Promise<number> {
  const began = performance.now();
  const hits: Record<string, number> = {};
  const rules = new Map<string, { seeds: number; first: number; detail: string; replay: string }>();
  let seeds = 0;
  function* chunks(): Generator<Job> {
    for (let first = start; (count === null || first < start + count) && (minutes === null || performance.now() - began < minutes * 60_000); first += CHUNK) {
      yield { first, count: count === null ? CHUNK : Math.min(CHUNK, start + count - first) };
    }
  }
  await pool(count === null ? workers : Math.min(workers, Math.ceil(count / CHUNK)), setUp, chunks(), (done) => {
    if (!("found" in done)) return;
    seeds += done.seeds;
    for (const [name, struck] of Object.entries(done.hits)) hits[name] = (hits[name] ?? 0) + struck;
    for (const { rule, seed, detail } of done.found) {
      const entry = rules.get(rule) ?? { seeds: 0, first: Infinity, detail, replay: "" };
      entry.seeds += 1;
      if (seed < entry.first) Object.assign(entry, { first: seed, detail });
      rules.set(rule, entry);
    }
  });
  const seconds = Math.round((performance.now() - began) / 100) / 10;
  console.log(`inbox: ${seeds} seeds from ${start} in ${seconds} s`);
  console.log(`  faults struck: ${FAULTS.filter((name) => hits[name]).map((name) => `${name} ${hits[name]}`).join(", ") || "none"}`);
  if (rules.size > 0) {
    const jobs = [...rules].map(([rule, { first }]): Job => ({ shrink: first, rule, whole: !(rule in KNOWN) }));
    await pool(Math.min(workers, jobs.length), setUp, jobs.values(), (done) => {
      if ("rule" in done) rules.get(done.rule)!.replay = done.trace;
    });
  }
  const failures = Object.fromEntries([...rules].sort(([a], [b]) => (a < b ? -1 : 1)));
  for (const [rule, { seeds: broken, first, detail, replay: again }] of Object.entries(failures)) {
    console.log(`  ${rule in KNOWN ? "KNOWN" : "FAIL"} ${rule}: ${broken} seeds, first ${first}\n    ${KNOWN[rule] ?? detail}\n    ${again}`);
  }
  if (rules.size === 0) console.log("  no failures");
  console.log(`  traces in ${relative(process.cwd(), setUp.traces) || "."}`);
  if (json) writeFileSync(json, `${JSON.stringify({ harness: "inbox", start, seeds, seconds, faults: hits, failures }, null, 1)}\n`);
  return Object.keys(failures).some((rule) => !(rule in KNOWN)) ? 1 : 0;
}

// ---- The command

function number(name: string, value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed) || parsed < 0) throw new Error(`--${name} takes a number, not ${JSON.stringify(value)}`);
  return parsed;
}

function faultsNamed(names: string): string[] {
  if (names === "none") return [];
  if (names === "all") return [...FAULTS];
  const chosen = names.split(",");
  const unknown = chosen.filter((name) => !(FAULTS as readonly string[]).includes(name));
  if (unknown.length > 0) throw new Error(`no fault ${unknown.join(", ")}; there are ${FAULTS.join(", ")}`);
  return chosen;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      seed: { type: "string" }, faults: { type: "string" }, replay: { type: "string" }, start: { type: "string" }, count: { type: "string" }, minutes: { type: "string" },
      workers: { type: "string" }, traces: { type: "string" }, json: { type: "string" }, quiet: { type: "boolean", default: false }, wrangler: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const [seed, start, count, minutes, workers] = [number("seed", values.seed), number("start", values.start), number("count", values.count), number("minutes", values.minutes), number("workers", values.workers)];
  const faults = values.faults === undefined ? null : faultsNamed(values.faults);
  const traces = resolve(values.traces ?? join(import.meta.dir, "traces"));

  const text = await bundle();
  const sources = readdirSync(import.meta.dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).sort();
  const hash = [text, ...sources.map((name) => readFileSync(join(import.meta.dir, name), "utf8"))].reduce((sum, part) => sum.update(part), createHash("sha256")).digest("hex").slice(0, 16);
  if (values.replay !== undefined) return replay(values.replay, { evaluate: compile(text), hash }, values.quiet);
  if (seed !== null) return one(whole(seed, { faults, wrangler: values.wrangler }), { evaluate: compile(text), hash }, values.quiet, traces);
  return sweep({ start: start ?? 0, count: count ?? (minutes === null ? 2000 : null), minutes, workers: Math.max(1, workers ?? availableParallelism()), json: values.json ?? null }, { text, hash, traces, faults, wrangler: values.wrangler });
}

if (process.argv[2] === "--worker") worker();
else {
  process.exit(await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    return 2;
  }));
}
