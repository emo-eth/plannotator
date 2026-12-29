/**
 * A simulated process that runs the bundled Inbox server.
 *
 * The bundle is one CommonJS text. It is evaluated as the body of a function whose parameters shadow every global that
 * reaches the machine, and `require` hands out simulated builtins. Each process evaluates it again, so a restart starts
 * with fresh module state, as a real one does. What is not simulated stops the run with an error that names it.
 */
import nodeCrypto from "node:crypto";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { BlockList, isIP, isIPv4, isIPv6 } from "node:net";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import zlib from "node:zlib";
import type { InboxServer, InboxServerOptions } from "../packages/server/inbox";
import type { decodeInboxAgentPairing } from "../packages/shared/inbox/agent-pairing";
import type { InboxStore } from "../packages/shared/inbox/store";
import { type Disk, fsError, fsFor, type Gate } from "./disk";
import { type Dice, type Kernel, Killed } from "./kernel";

export const HOME = "/Users/sim";
const REPO = join(import.meta.dir, "..");
const SOURCE = "/Applications/plannotator/entry.js";

export type InboxModule = {
  startInboxServer: (options?: InboxServerOptions) => Promise<InboxServer>;
  InboxStore: typeof InboxStore;
  decodeInboxAgentPairing: typeof decodeInboxAgentPairing;
};
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Listener = { process: Process; server: Bun.Server<unknown>; fetch: (request: Request, server: Bun.Server<unknown>) => Response | Promise<Response> };

/** Ports of the simulated machine, and what answers a request that leaves the server. */
export type Network = { ports: Map<number, Listener>; fetch: Fetch };

const SHADOWED = [
  "require", "Date", "Math", "performance", "crypto", "fetch", "Bun", "process", "globalThis", "AbortSignal", "WebSocket", "Atomics", "console",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "queueMicrotask",
] as const;
type Shadows = Record<(typeof SHADOWED)[number], unknown>;
export type Evaluate = (...shadows: unknown[]) => (exports: object, require: unknown, module: object, file: string, dir: string) => void;

/** Bundle the server once: every process of every run evaluates this text. */
export async function bundle(): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "entry.ts")], target: "bun", format: "cjs", throw: false });
  if (!built.success) throw new AggregateError(built.logs, "sim: the Inbox server does not bundle");
  const text = await built.outputs.find((output) => output.kind === "entry-point")!.text();
  return text.slice(text.indexOf("(function("));
}

export function compile(text: string): Evaluate {
  return new Function(...SHADOWED, `return ${text}`) as Evaluate;
}

export class NotSimulated extends Error {}

/** Builtins with no clock, disk, network or chance in them. */
const PURE = new Set(["path", "url", "util", "buffer", "events", "stream", "stream/promises", "string_decoder", "async_hooks", "bun:jsc", "readline"]);
const real = createRequire(join(REPO, "packages/server/inbox.ts"));

export class Process {
  alive = true;
  readonly pid: number;
  /** Lines the process wrote to its log. */
  readonly log: string[] = [];
  readonly exports: InboxModule;
  readonly env: Record<string, string | undefined>;
  private readonly onDeath: (() => void)[] = [];
  private readonly random: Dice;

  constructor(
    readonly name: string,
    private readonly kernel: Kernel,
    private readonly network: Network,
    disk: () => Disk,
    gate: Gate,
    evaluate: Evaluate,
    /** An exception nobody caught ends a real process. */
    private readonly uncaught: (error: unknown) => void,
  ) {
    this.random = kernel.stream(`process/${name}`);
    this.pid = 400 + this.random.int(0, 90_000);
    this.env = { HOME, USER: "sim", PATH: "/usr/bin:/bin", TMPDIR: "/tmp", TZ: "UTC", LANG: "en_US.UTF-8", SHELL: "/bin/zsh", PLANNOTATOR_DATA_DIR: `${HOME}/.plannotator`, PLANNOTATOR_RELAY_URL: "http://127.0.0.1:9" };
    const module = { exports: {} as InboxModule };
    const shadows = this.shadows(disk, gate);
    evaluate(...SHADOWED.map((name) => shadows[name]))(module.exports, shadows.require, module, SOURCE, "/Applications/plannotator");
    this.exports = module.exports;
  }

  /** Nothing it does from here on has an effect: every simulated call throws `Killed`. */
  kill(): void {
    if (!this.alive) return;
    this.alive = false;
    for (const [port, listener] of this.network.ports) if (listener.process === this) this.network.ports.delete(port);
    for (const end of this.onDeath.splice(0)) end();
  }

  /** Called when the process dies; returns a way to take it back. */
  atDeath(fn: () => void): () => void {
    this.onDeath.push(fn);
    return () => {
      const at = this.onDeath.indexOf(fn);
      if (at >= 0) this.onDeath.splice(at, 1);
    };
  }

  private living(): void {
    if (!this.alive) throw new Killed();
  }

  private missing(what: string): never {
    this.living();
    const error = new NotSimulated(`sim: ${what} is not simulated`);
    this.kernel.problem("not-simulated", `${error.message}\n${error.stack?.split("\n").slice(2, 6).join(" ")}`);
    throw error;
  }

  /** An object that has `members` and names whatever else is read from it. */
  private closed<T extends object>(name: string, members: T): T {
    return new Proxy(members, {
      get: (target, key, self) => {
        if (key in target || typeof key === "symbol" || key === "__esModule" || key === "then" || key === "toJSON") return Reflect.get(target, key, self);
        return this.missing(`${name}.${key}`);
      },
    });
  }

  /** Run `fn` as the process would: not at all once it is dead, and what it throws ends it. */
  private guard(fn: () => void): void {
    if (!this.alive) return;
    try {
      fn();
    } catch (error) {
      if (!(error instanceof Killed)) this.uncaught(error);
    }
  }

  private after(ms: number, fn: () => void): () => void {
    return this.kernel.after(ms, () => this.guard(fn));
  }

  private readonly later = <T>(work: () => T): Promise<T> => {
    this.living();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.after(this.random.between(0.05, 0.6), () => {
      try {
        resolve(work());
      } catch (error) {
        reject(error);
      }
    });
    return promise;
  };

  private shadows(disk: () => Disk, gate: Gate): Shadows {
    const { kernel, random } = this;
    // Reading the clock takes a moment, so that a loop that waits for it to move ends.
    const tick = () => {
      this.living();
      kernel.now += 0.0005;
      return kernel.now;
    };
    const wall = () => Math.floor(tick() + kernel.wall() - kernel.now);
    const block = (ms: number) => {
      this.living();
      kernel.now += Math.max(0, ms);
    };
    const SimDate: DateConstructor = new Proxy(Date, {
      construct: (target, args, self): Date => Reflect.construct(target, args.length === 0 ? [wall()] : args, self === SimDate ? target : self) as Date,
      apply: () => new Date(wall()).toString(),
      get: (target, key) => (key === "now" ? wall : Reflect.get(target, key)),
    });

    type Timer = { stop: () => void };
    const timers = new Map<number, Timer>();
    let nextTimer = 1;
    const timer = (fn: (...args: unknown[]) => void, ms: unknown, args: unknown[], repeat: boolean) => {
      this.living();
      const id = nextTimer++;
      const wait = Math.max(1, Number(ms) || 0);
      const start = () => {
        timers.get(id)?.stop();
        timers.set(id, {
          stop: this.after(wait, () => {
            if (repeat) start();
            else timers.delete(id);
            fn(...args);
          }),
        });
      };
      start();
      const handle = { id, ref: () => handle, unref: () => handle, hasRef: () => true, refresh: () => (start(), handle), close: () => clear(handle), [Symbol.toPrimitive]: () => id, [Symbol.dispose]: () => clear(handle) };
      return handle;
    };
    const clear = (handle: unknown) => {
      const id = Number(handle);
      timers.get(id)?.stop();
      timers.delete(id);
    };
    const setTimeout = (fn: () => void, ms?: number, ...args: unknown[]) => timer(fn, ms, args, false);
    const sleep = (ms: number | Date) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      timer(() => resolve(), typeof ms === "number" ? ms : ms.getTime() - wall(), [], false);
      return promise;
    };

    const fill = <T extends ArrayBufferView>(view: T): T => {
      this.living();
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      for (let i = 0; i < bytes.length; i++) bytes[i] = random.int(0, 255);
      return view;
    };
    const uuid = () => {
      const bytes = fill(Buffer.alloc(16));
      bytes[6] = (bytes[6]! & 0x0f) | 0x40;
      bytes[8] = (bytes[8]! & 0x3f) | 0x80;
      return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
    };
    const subtle = new Proxy(crypto.subtle, {
      get: (target, key) => {
        const method = Reflect.get(target, key) as unknown;
        return typeof method === "function" ? (...args: unknown[]) => kernel.outside(0.5, () => method.apply(target, args) as Promise<unknown>) : method;
      },
    });
    const webcrypto = this.closed("crypto", { getRandomValues: fill, randomUUID: uuid, subtle });
    const builtinCrypto = new Proxy(nodeCrypto, {
      get: (target, key) => {
        if (key === "randomUUID") return uuid;
        if (key === "randomBytes") return (size: number) => fill(Buffer.alloc(size));
        if (key === "randomFillSync" || key === "getRandomValues") return fill;
        if (key === "randomInt") return (low: number, high?: number) => (high === undefined ? random.int(0, low - 1) : random.int(low, high - 1));
        if (key === "webcrypto") return webcrypto;
        if (typeof key === "string" && /^(random|generate|scrypt$|pbkdf2$|hkdf$)/.test(key)) return () => this.missing(`crypto.${key}`);
        return Reflect.get(target, key) as unknown;
      },
    });

    const files = fsFor(disk, (call) => (this.living(), gate(call)), this.later, SimDate);
    const absent = (command: string) => Object.assign(fsError("ENOENT", `spawn ${command}`, command), { spawnargs: [] });
    /** No program is installed on this machine, so no child ever starts. */
    const spawn = (command: string) => {
      this.living();
      const child = Object.assign(new EventEmitter(), { pid: undefined, stdin: new PassThrough(), stdout: Readable.from([]), stderr: Readable.from([]), exitCode: null, killed: false, kill: () => false, ref() {}, unref() {} });
      this.after(1, () => {
        if (child.listenerCount("error") === 0) child.once("error", () => {});
        child.emit("error", absent(command));
        child.emit("close", -2, null);
      });
      return child;
    };
    const spawnSync = (command: string) => (block(0.5), { pid: 0, status: null, signal: null, stdout: "", stderr: "", output: [null, "", ""], error: absent(command) });
    const execFile = (command: string, ...rest: unknown[]) => {
      const done = rest.findLast((arg) => typeof arg === "function") as ((error: unknown, stdout: string, stderr: string) => void) | undefined;
      const child = spawn(command);
      child.on("error", (error) => done?.(error, "", ""));
      return child;
    };
    const execFileSync = (command: string) => {
      throw absent(command);
    };
    const bunSpawn = (command: string[] | { cmd: string[] }): never => {
      this.living();
      throw absent((Array.isArray(command) ? command : command.cmd)[0]!);
    };

    /** Nothing listens on this machine but the Inbox, and nothing outside is reached but through `fetch`. */
    const connection = () => {
      this.living();
      const socket = Object.assign(new PassThrough(), { setTimeout: () => socket, setNoDelay: () => socket, setKeepAlive: () => socket, ref: () => socket, unref: () => socket });
      socket.on("error", () => {});
      this.after(1, () => socket.destroy(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" })));
      return socket;
    };
    const fetch: Fetch = async (url, init) => {
      this.living();
      const answer = await this.network.fetch(String(url), init ?? {});
      this.living();
      return answer;
    };
    const serve = (options: { port?: number; hostname?: string; fetch: Listener["fetch"] }) => {
      this.living();
      const ports = this.network.ports;
      const port = options.port || 49_152 + random.int(0, 16_000);
      if (ports.has(port)) throw Object.assign(new Error(`Failed to start server. Is port ${port} in use?`), { code: "EADDRINUSE", syscall: "listen" });
      const server = this.closed("server", {
        port, hostname: options.hostname ?? "0.0.0.0", url: new URL(`http://${options.hostname ?? "localhost"}:${port}/`), development: false, id: "", pendingRequests: 0, pendingWebSockets: 0,
        stop: () => {
          ports.delete(port);
          return Promise.resolve();
        },
        requestIP: () => ({ address: "127.0.0.1", family: "IPv4", port: 50_000 }), timeout() {}, ref() {}, unref() {}, upgrade: () => false,
      }) as unknown as Bun.Server<unknown>;
      ports.set(port, { process: this, server, fetch: options.fetch });
      return server;
    };

    class SimFile extends Blob {
      readonly name: string;
      private readonly there: boolean;
      constructor(path: string | URL, options?: BlobPropertyBag) {
        const there = files.fs.existsSync as (path: unknown) => boolean;
        const read = files.fs.readFileSync as (path: unknown) => Buffer<ArrayBuffer>;
        const found = there(path);
        super(found ? [read(path)] : [], { type: options?.type ?? Bun.file(String(path)).type });
        this.name = String(path);
        this.there = found;
      }
      exists = () => Promise.resolve(this.there);
    }
    const { hash, deepEquals, TOML, YAML, SHA256, CryptoHasher, Transpiler, zstdCompressSync, zstdDecompressSync, inspect, escapeHTML, stringWidth, semver, version } = Bun;
    const bun = this.closed("Bun", {
      hash, deepEquals, TOML, YAML, SHA256, CryptoHasher, Transpiler, zstdCompressSync, zstdDecompressSync, inspect, escapeHTML, stringWidth, semver, version,
      main: SOURCE, env: this.env, sleep, sleepSync: block, which: () => null, serve, spawn: bunSpawn, spawnSync: bunSpawn, fetch,
      file: (path: string | URL, options?: BlobPropertyBag) => new SimFile(path, options),
      write: async (path: string, data: string | Uint8Array | Blob | Response) => {
        const bytes = typeof data === "string" || data instanceof Uint8Array ? data : Buffer.from(await data.arrayBuffer());
        return this.later(() => (files.fs.writeFileSync as (path: string, data: string | Uint8Array) => void)(path, bytes)).then(() => bytes.length);
      },
      resolveSync: (name: string) => {
        throw new Error(`Cannot find module '${name}'`);
      },
    });

    const say = (text: unknown) => (this.log.push(String(text).trimEnd()), true);
    const began = kernel.now;
    const nobody = Object.assign(new Error("kill ESRCH"), { code: "ESRCH", syscall: "kill" });
    const signals = new EventEmitter();
    signals.setMaxListeners(0);
    const memory = { rss: 2e8, heapTotal: 1e8, heapUsed: 5e7, external: 1e6, arrayBuffers: 1e6 };
    const simProcess: object = this.closed("process", {
      env: this.env, platform: "darwin", arch: "arm64", pid: this.pid, ppid: 1, execPath: "/opt/homebrew/bin/bun", argv: ["/opt/homebrew/bin/bun", SOURCE], argv0: "bun", execArgv: [], title: "plannotator",
      version: process.version, versions: process.versions, release: process.release, config: process.config, report: undefined, browser: undefined, exitCode: undefined, stdin: new PassThrough(), type: undefined, pkg: undefined, noDeprecation: undefined,
      stderr: { write: say, isTTY: false, fd: 2, on() {}, once() {} }, stdout: { write: say, isTTY: false, fd: 1, on() {}, once() {} },
      cwd: () => HOME, chdir() {}, umask: () => 0o022, getuid: () => 501, geteuid: () => 501, getgid: () => 20, getegid: () => 20, getgroups: () => [20], uptime: () => (tick() - began) / 1000,
      hrtime: Object.assign(() => [Math.floor(tick() / 1000), Math.floor((kernel.now % 1000) * 1e6)], { bigint: () => BigInt(Math.floor(tick() * 1e6)) }),
      memoryUsage: Object.assign(() => memory, { rss: () => memory.rss }), cpuUsage: () => ({ user: 0, system: 0 }), resourceUsage: () => ({ userCPUTime: 0, systemCPUTime: 0, maxRSS: 2e5 }),
      nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) => process.nextTick(fn, ...args), emitWarning: say, abort: () => this.missing("process.abort"),
      on: (name: string, fn: () => void) => (signals.on(name, fn), simProcess), once: (name: string, fn: () => void) => (signals.once(name, fn), simProcess), addListener: (name: string, fn: () => void) => (signals.on(name, fn), simProcess),
      off: (name: string, fn: () => void) => (signals.off(name, fn), simProcess), removeListener: (name: string, fn: () => void) => (signals.off(name, fn), simProcess), listenerCount: (name: string) => signals.listenerCount(name), listeners: (name: string) => signals.listeners(name), emit: () => false,
      kill: (pid: number, signal?: string | number) => {
        if (pid !== this.pid) throw nobody;
        if (signal !== 0) this.missing(`process.kill(${String(signal)})`);
        return true;
      },
      exit: () => {
        this.uncaught(new Error("process.exit was called"));
        throw new Killed();
      },
    });

    const now = () => tick() - began;
    const simPerformance = this.closed("performance", { now, timeOrigin: kernel.wall(), mark() {}, measure() {}, clearMarks() {}, clearMeasures() {} });
    const SimAbortSignal = new Proxy(AbortSignal, {
      get: (target, key) => {
        if (key !== "timeout") return Reflect.get(target, key) as unknown;
        return (ms: number) => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
          return controller.signal;
        };
      },
    });
    const os = this.closed("os", {
      homedir: () => HOME, tmpdir: () => "/tmp", hostname: () => "sim.local", platform: () => "darwin", type: () => "Darwin", release: () => "27.2.0", version: () => "Darwin 27.2.0", arch: () => "arm64", machine: () => "arm64", endianness: () => "LE", EOL: "\n",
      networkInterfaces: () => ({}), userInfo: () => ({ username: "sim", uid: 501, gid: 20, shell: "/bin/zsh", homedir: HOME }), uptime: () => 1e5 + tick() / 1000, cpus: () => Array.from({ length: 8 }, () => ({ model: "sim", speed: 1, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } })),
      availableParallelism: () => 8, loadavg: () => [1, 1, 1], freemem: () => 8e9, totalmem: () => 16e9, setPriority() {}, getPriority: () => 0, constants: osConstants,
    });
    /** The callback forms run on the host's threads; their synchronous twins give the same bytes at a simulated time. */
    const compress = new Proxy(zlib, {
      get: (target, key) => {
        const twin = typeof key === "string" ? (Reflect.get(target, `${key}Sync`) as ((...args: unknown[]) => Buffer) | undefined) : undefined;
        if (!twin) return Reflect.get(target, key) as unknown;
        return (...args: unknown[]) => {
          const done = args.pop() as (error: unknown, value?: Buffer) => void;
          this.later(() => twin(...args)).then((value) => done(null, value), (error) => done(error));
        };
      },
    });
    const child_process = this.closed("child_process", { spawn, spawnSync, execFile, execFileSync, exec: execFile, execSync: execFileSync, fork: spawn });
    const net = this.closed("net", { isIP, isIPv4, isIPv6, BlockList, createConnection: connection, connect: connection, createServer: () => this.missing("net.createServer") });
    const modules: Record<string, unknown> = {
      fs: files.fs, "fs/promises": files.promises, os, crypto: builtinCrypto, child_process, net, process: simProcess, zlib: compress,
      "timers/promises": this.closed("timers/promises", { setTimeout: (ms: number, value?: unknown) => sleep(ms).then(() => value), setImmediate: (value?: unknown) => sleep(0).then(() => value) }),
      "dns/promises": this.closed("dns/promises", { lookup: async (name: string) => { throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" }); } }),
      tls: this.closed("tls", { connect: connection }), https: this.closed("https", { request: connection, get: connection }), http2: this.closed("http2", { connect: connection }),
      "bun:sqlite": this.closed("bun:sqlite", { Database: class { constructor(path: string) { void path; throw new Error("sim: no database is on this disk"); } } }),
      "bun:ffi": this.closed("bun:ffi", { FFIType: {}, ptr: () => 0, suffix: "dylib", dlopen: () => { throw new Error("sim: no native library"); } }),
      bun,
      module: this.closed("module", { createRequire: () => require, builtinModules: [] }),
    };
    const require = Object.assign((name: string): unknown => {
      const plain = name.replace(/^node:/, "");
      if (plain in modules) return modules[plain];
      if (PURE.has(plain) || plain.startsWith("ajv")) return real(name);
      return this.missing(`require("${name}")`);
    }, {
      resolve: (name: string) => {
        throw Object.assign(new Error(`Cannot find module '${name}'`), { code: "MODULE_NOT_FOUND" });
      },
    });
    // A default import of a builtin reads `default`; the real ones have it.
    for (const module of Object.values(modules)) if (!("default" in (module as object))) (module as { default: unknown }).default = module;

    const quiet = (...args: unknown[]) => void say(args.map(String).join(" "));
    const shadows: Shadows = {
      require, Date: SimDate, Math: Object.create(Math, { random: { value: () => (this.living(), random()) } }), performance: simPerformance, crypto: webcrypto, fetch, Bun: bun, process: simProcess, globalThis: undefined, AbortSignal: SimAbortSignal,
      WebSocket: class { constructor(url: string) { throw new Error(`sim: no socket reaches ${url}`); } },
      Atomics: { wait: (_cell: unknown, _index: number, _value: number, ms: number) => (block(ms), "timed-out") },
      console: { log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet, trace: quiet },
      setTimeout, clearTimeout: clear, setInterval: (fn: () => void, ms?: number, ...args: unknown[]) => timer(fn, ms, args, true), clearInterval: clear,
      setImmediate: (fn: () => void, ...args: unknown[]) => timer(fn, 0, args, false), clearImmediate: clear,
      queueMicrotask: (fn: () => void) => queueMicrotask(() => this.guard(fn)),
    };
    const own: Record<PropertyKey, unknown> = { ...shadows };
    shadows.globalThis = new Proxy(own, {
      get: (target, key) => (key === "globalThis" ? shadows.globalThis : Reflect.get(key in target ? target : globalThis, key) as unknown),
      has: (target, key) => key in target || key in globalThis,
    });
    return shadows;
  }
}
