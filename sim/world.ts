/**
 * One simulated Mac with the Inbox installed: its disk, the Inbox process that a supervisor starts again whenever it
 * ends, and the connections of everyone who talks to it. The faults strike here.
 */
import type { InboxServer } from "../packages/server/inbox";
import { Disk, fsError, type Gate } from "./disk";
import { Kernel, Killed, type Limits } from "./kernel";
import { type Evaluate, HOME, type Network, Process } from "./machine";

export const FAULTS = ["crash", "duplicate", "reorder", "disconnect", "sse_drop", "disk_slow", "disk_full", "webhook_down"] as const;
export const DATA = `${HOME}/.plannotator`;
/** How often each fault may strike where it can, and how many times in one run. */
const RATES: Record<(typeof FAULTS)[number], [rate: number, most: number]> = {
  crash: [0.012, 4], duplicate: [0.25, 12], reorder: [0.2, 12], disconnect: [0.12, 12], sse_drop: [0.08, 8], disk_slow: [0.02, 10], disk_full: [0.02, 5], webhook_down: [0.4, 8],
};

/** The connection ended before an answer arrived. */
export class Dropped extends Error {}

export type Call = {
  method?: "GET" | "POST";
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** The request carries an idempotency key, so the network may deliver it twice. */
  keyed?: boolean;
};
export type Answer = { status: number; text: string };

export class World {
  readonly kernel: Kernel;
  readonly disk: Disk;
  readonly network: Network;
  process: Process | null = null;
  /** The running Inbox once it serves. */
  server: InboxServer | null = null;
  /** Writes fail until then: a full disk stays full for a while. */
  private fullUntil = -1;
  /** When a write last failed, so that a refusal it caused is not counted as the server's own. */
  lastFull = -Infinity;
  /** A refused write left a whole record on the disk, short of nothing but its newline. */
  refusedLineKept = false;
  private boots = 0;
  private writes = 0;
  private posts = 0;
  /** How many requests each client or operation has made: their places keep their names when another one is left out. */
  private readonly calls = new Map<string, number>();
  /** What the outside answers when the Inbox calls it. */
  webhook: (url: string, init: RequestInit) => Promise<Response> = () => Promise.reject(new TypeError("Unable to connect"));

  constructor(seed: number, limits: Limits, readonly evaluate: Evaluate) {
    this.kernel = new Kernel(seed, limits);
    this.disk = new Disk(() => this.kernel.wall());
    this.disk.folder("/tmp");
    this.disk.put(`${DATA}/config.json`, JSON.stringify({ updateCheck: false }));
    this.network = { ports: new Map(), fetch: (url, init) => this.outward(url, init) };
  }

  strike(fault: (typeof FAULTS)[number], where: string): string | null {
    const [rate, most] = RATES[fault];
    return this.kernel.strikes(fault, where, rate, most);
  }

  /** Every disk call of the Inbox process comes through here. */
  private readonly gate: Gate = ({ op, path, bytes, writes }) => {
    const { kernel } = this;
    if (!writes) return null;
    const where = `${this.process?.name ?? "boot"}/write-${++this.writes}`;
    const name = path.slice(DATA.length + 1);
    const part = (id: string) => (bytes === null ? kernel.stream(`strike/${id}`).int(0, 1) : kernel.stream(`strike/${id}`).int(0, bytes));
    const slow = this.strike("disk_slow", where);
    if (slow) {
      const ms = kernel.stream(`strike/${slow}`).between(50, 4000);
      kernel.note("disk", "slow", `${op} ${name} takes ${Math.round(ms)} ms`);
      kernel.now += ms;
    }
    const crash = this.strike("crash", where);
    if (crash) {
      const keep = part(crash);
      kernel.note("inbox", "crash", `in ${op} ${name}${bytes === null ? (keep ? ", done" : ", not done") : `, ${keep} of ${bytes} bytes written`}`);
      return { keep, then: () => { this.end(); throw new Killed(); } };
    }
    const full = kernel.now < this.fullUntil ? where : this.strike("disk_full", where);
    if (full && op !== "unlink" && op !== "rmdir") {
      if (kernel.now >= this.fullUntil) this.fullUntil = kernel.now + kernel.stream(`strike/${full}/spell`).pick([0, 0, 5, 200, 3000]);
      this.lastFull = kernel.now;
      // A write that got all of its bytes out did not fail.
      const keep = bytes === null ? 0 : Math.min(part(full), Math.max(0, bytes - 1));
      if (bytes !== null && keep === bytes - 1 && name.endsWith(".jsonl")) this.refusedLineKept = true;
      kernel.note("disk", "full", `${op} ${name}${bytes === null ? "" : `, ${keep} of ${bytes} bytes written`}`);
      return { keep, then: () => { throw fsError("ENOSPC", op, path); } };
    }
    return null;
  };

  /** Start the Inbox, and start it again a moment after it ends, as its supervisor does. */
  boot(): void {
    const { kernel } = this;
    const process = new Process(`inbox-${++this.boots}`, kernel, this.network, () => this.disk, this.gate, this.evaluate, (error) => {
      kernel.problem("server-error", `the Inbox ended by itself: ${describe(error)}`);
      this.end();
    });
    this.process = process;
    this.writes = 0;
    const began = kernel.now;
    kernel.note("inbox", "start", process.name);
    process.exports.startInboxServer({ dataDir: DATA, binaryPath: null, phones: false, version: "0.0.0" }).then(
      (server) => {
        if (!process.alive) return;
        this.server = server;
        kernel.note("inbox", "serves", `port ${server.port}`);
      },
      (error: unknown) => {
        if (!process.alive) return;
        kernel.note("inbox", "start failed", describe(error));
        if (this.lastFull < began) kernel.problem("server-error", `the Inbox does not start: ${describe(error)}`);
        this.end();
      },
    );
  }

  private end(): void {
    this.process?.kill();
    this.server = null;
    this.kernel.after(this.kernel.stream(`down/${this.boots}`).between(20, 3000), () => this.boot());
  }

  /** An ordinary stop, and a start after it. */
  restart(): void {
    if (!this.server) return;
    this.kernel.note("inbox", "stop");
    this.server.stop();
    this.end();
  }

  /** Settles as `work` does, or fails as soon as the process ends. */
  private during<T>(process: Process, work: Promise<T>): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const cut = () => reject(new Dropped("connection reset"));
    if (!process.alive) cut();
    const stop = process.atDeath(cut);
    // It may have died before it answered: what a dead process still computes reaches nobody.
    work.then((value) => (process.alive ? resolve(value) : cut()), (error) => (process.alive ? reject(error) : cut())).finally(stop);
    return promise;
  }

  /** The Inbox's side of one request. Fails when nobody listens. */
  private async deliver(call: Call, signal: AbortSignal): Promise<{ response: Response; process: Process }> {
    const { server } = this;
    const listener = server && this.network.ports.get(server.port);
    if (!listener) throw new Dropped("connection refused");
    const host = `127.0.0.1:${server.port}`;
    const request = new Request(`http://${host}${call.path}`, {
      method: call.method ?? "POST",
      headers: { host, ...(call.body === undefined ? {} : { "content-type": "application/json" }), ...call.headers },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      signal,
    });
    const response = await this.during(listener.process, Promise.resolve(listener.fetch(request, listener.server)));
    return { response, process: listener.process };
  }

  private place(of: string): string {
    const number = (this.calls.get(of) ?? 0) + 1;
    this.calls.set(of, number);
    return `${of}/${number}`;
  }

  /** One request and its answer over a network that may lose, delay or repeat it. `of` names what it is part of. */
  async exchange(who: string, of: string, call: Call): Promise<Answer> {
    const { kernel } = this;
    const where = this.place(of);
    const net = kernel.stream(`net/${where}`);
    let wait = net.between(0.2, 4);
    const late = this.strike("reorder", where);
    if (late) {
      wait = kernel.stream(`strike/${late}`).between(20, 6000);
      kernel.note(who, "delayed", `${call.path} by ${Math.round(wait)} ms`);
    }
    await kernel.sleep(wait);
    const twice = call.keyed ? this.strike("duplicate", where) : null;
    if (twice) {
      kernel.after(kernel.stream(`strike/${twice}`).pick([0, 1, 40, 5000]), () => {
        kernel.note(who, "duplicate", call.path);
        this.deliver(call, new AbortController().signal).then(({ response, process }) => this.during(process, response.text())).catch(() => {});
      });
    }
    const drop = this.strike("disconnect", where);
    // Only a keyed request may go on in the Inbox while its sender tries again.
    const way = drop ? kernel.stream(`strike/${drop}`).pick(call.keyed ? ["request", "answer", "abort"] : ["request", "answer"]) : null;
    if (way) kernel.note(who, "disconnect", `${call.path}: ${way === "request" ? "the request is lost" : way === "answer" ? "the answer is lost" : "the client goes away"}`);
    if (way === "request") throw new Dropped("connection reset");
    const gone = new AbortController();
    const work = this.deliver(call, gone.signal).then(async ({ response, process }) => ({ status: response.status, text: await this.during(process, response.text()) }));
    if (way === "abort") {
      work.catch(() => {});
      await kernel.sleep(kernel.stream(`strike/${drop!}/when`).between(0, 3));
      gone.abort();
      throw new Dropped("the client went away");
    }
    const answer = await work;
    await kernel.sleep(net.between(0.2, 4));
    if (way === "answer") throw new Dropped("connection reset");
    return answer;
  }

  /** An event stream. `read` gets each piece of text; the promise settles when the stream ends, whoever ended it. */
  async stream(path: string, headers: Record<string, string>, read: (text: string) => void): Promise<void> {
    const gone = new AbortController();
    const name = this.place("stream");
    const { response, process } = await this.deliver({ method: "GET", path, headers }, gone.signal);
    if (!response.ok || !response.body) throw new Dropped(`status ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (let piece = 1; ; piece++) {
      const { done, value } = await this.during(process, reader.read());
      if (done) return;
      const text = decoder.decode(value, { stream: true });
      const drop = this.strike("sse_drop", `${name}/${piece}`);
      if (drop) {
        const kept = this.kernel.stream(`strike/${drop}`).int(0, text.length);
        this.kernel.note("window", "stream drops", `after ${kept} of ${text.length} characters`);
        read(text.slice(0, kept));
        gone.abort();
        void reader.cancel().catch(() => {});
        return;
      }
      read(text);
    }
  }

  /** A request the Inbox makes: a wake of a cloud agent. */
  private async outward(url: string, init: RequestInit): Promise<Response> {
    const { kernel, process } = this;
    const where = `${process!.name}/post-${++this.posts}`;
    const crash = this.strike("crash", where);
    const sent = crash ? kernel.stream(`strike/${crash}`).chance(0.5) : true;
    if (crash && !sent) {
      kernel.note("inbox", "crash", `before it posts to ${url}`);
      this.end();
      throw new Killed();
    }
    const net = kernel.stream(`net/${where}`);
    await kernel.sleep(net.between(1, 40));
    const down = this.strike("webhook_down", where);
    const how = down ? kernel.stream(`strike/${down}`).pick(["unreachable", "error", "late"]) : null;
    if (how) kernel.note("cloud", "webhook", { unreachable: "does not answer the connection", error: "answers 503", late: "answers after the limit" }[how]!);
    if (how === "unreachable") throw new TypeError("Unable to connect. Is the computer able to access the url?");
    if (how === "error") return new Response("{}", { status: 503 });
    const answer = await this.webhook(url, init);
    if (crash) {
      kernel.note("inbox", "crash", `after it posted to ${url}`);
      this.end();
      throw new Killed();
    }
    if (how === "late") {
      const { promise, reject } = Promise.withResolvers<Response>();
      init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
      return promise;
    }
    await kernel.sleep(net.between(1, 40));
    return answer;
  }
}

export function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const at = error.stack?.split("\n").filter((line) => line.trim().startsWith("at ")).slice(0, 4).map((line) => line.trim().replace(/\(.*[/:](\d+:\d+)\)$/, "($1)")).join(" ");
  return `${error.name}: ${error.message} ${at ?? ""}`;
}
