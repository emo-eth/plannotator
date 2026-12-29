/**
 * A disk in memory, and the `node:fs` and `node:fs/promises` a simulated process sees on it.
 *
 * The disk outlives the processes that use it. A process reaches it through `fsFor`, whose `gate` is asked before every
 * call: it may take time, fail the call, or kill the process with part of the write on the disk.
 */
import { constants } from "node:fs";
import { dirname, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

type Kind = "file" | "dir" | "link";
type Node = {
  ino: number; kind: Kind; mode: number; mtime: number; ctime: number; birth: number; links: number;
  data: Uint8Array; size: number; entries: Map<string, Node>; target: string;
};

const ERRNO: Record<string, [number, string]> = {
  ENOENT: [-2, "no such file or directory"], EEXIST: [-17, "file already exists"], ENOTDIR: [-20, "not a directory"],
  EISDIR: [-21, "illegal operation on a directory"], ENOTEMPTY: [-66, "directory not empty"], EBADF: [-9, "bad file descriptor"],
  EINVAL: [-22, "invalid argument"], ENOSPC: [-28, "no space left on device"], ELOOP: [-62, "too many symbolic links encountered"],
  EPERM: [-1, "operation not permitted"],
};

export function fsError(code: string, syscall: string, path?: string): NodeJS.ErrnoException {
  const [errno, words] = ERRNO[code]!;
  const error = new Error(`${code}: ${words}, ${syscall}${path === undefined ? "" : ` '${path}'`}`) as NodeJS.ErrnoException;
  return Object.assign(error, { code, errno, syscall, ...(path === undefined ? {} : { path }) });
}

/** What a gate lets a call do: all of a write, or only its first `keep` bytes before `then` is thrown. */
export type Pass = { keep: number; then: () => never } | null;
export type Gate = (call: { op: string; path: string; bytes: number | null; writes: boolean }) => Pass;

export class Disk {
  private nextIno = 2;
  readonly root: Node;
  /** Counts every change, so a reader knows when to look again. */
  changes = 0;

  constructor(private readonly clock: () => number) {
    this.root = this.node("dir", 0o755);
  }

  node(kind: Kind, mode: number): Node {
    const at = this.clock();
    return { ino: this.nextIno++, kind, mode, mtime: at, ctime: at, birth: at, links: 1, data: EMPTY, size: 0, entries: new Map(), target: "" };
  }

  /** The same files on another disk, for a reader that must not touch these. */
  clone(): Disk {
    const copy = new Disk(this.clock);
    const seen = new Map<Node, Node>();
    const walk = (from: Node): Node => {
      const known = seen.get(from);
      if (known) return known;
      const to: Node = { ...from, data: from.data.slice(0, from.size), entries: new Map() };
      seen.set(from, to);
      for (const [name, child] of from.entries) to.entries.set(name, walk(child));
      return to;
    };
    Object.assign(copy.root, walk(this.root));
    copy.nextIno = this.nextIno;
    return copy;
  }

  /** The folder that holds `path`, the last name, and what is there. Follows links on the way, and at the end if asked. */
  find(path: string, syscall: string, follow = true, hops = 0): { dir: Node; name: string; node: Node | undefined; real: string } {
    if (hops > 40) throw fsError("ELOOP", syscall, path);
    const parts = resolve("/", path).split("/").filter(Boolean);
    let dir = this.root;
    let real = "";
    if (parts.length === 0) return { dir, name: "", node: dir, real: "/" };
    for (let i = 0; ; i++) {
      const name = parts[i]!;
      const node = dir.entries.get(name);
      const last = i === parts.length - 1;
      if (node?.kind === "link" && (!last || follow)) {
        const rest = parts.slice(i + 1).join("/");
        return this.find(resolve(real || "/", node.target, rest), syscall, follow, hops + 1);
      }
      if (last) return { dir, name, node, real: `${real}/${name}` };
      if (!node) throw fsError("ENOENT", syscall, path);
      if (node.kind !== "dir") throw fsError("ENOTDIR", syscall, path);
      dir = node;
      real += `/${name}`;
    }
  }

  need(path: string, syscall: string, follow = true): Node {
    const { node } = this.find(path, syscall, follow);
    if (!node) throw fsError("ENOENT", syscall, path);
    return node;
  }

  touch(node: Node): void {
    node.mtime = node.ctime = this.clock();
    this.changes += 1;
  }

  write(node: Node, bytes: Uint8Array, at: number): void {
    const end = at + bytes.length;
    if (end > node.data.length) {
      const grown = new Uint8Array(Math.max(end, node.data.length * 2, 256));
      grown.set(node.data.subarray(0, node.size));
      node.data = grown;
    }
    if (at > node.size) node.data.fill(0, node.size, at);
    node.data.set(bytes, at);
    node.size = Math.max(node.size, end);
    this.touch(node);
  }

  folder(path: string, mode = 0o755): string | undefined {
    let made: string | undefined;
    const parts = resolve("/", path).split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const at = `/${parts.slice(0, i).join("/")}`;
      const { dir, name, node } = this.find(at, "mkdir");
      if (node && node.kind !== "dir") throw fsError(i === parts.length ? "EEXIST" : "ENOTDIR", "mkdir", path);
      if (node) continue;
      dir.entries.set(name, this.node("dir", mode));
      this.touch(dir);
      made ??= at;
    }
    return made;
  }

  /** Put a file there, as an installer would. The bytes are not copied. */
  put(path: string, data: Uint8Array | string): void {
    this.folder(dirname(path));
    const { dir, name } = this.find(path, "open");
    const node = this.node("file", 0o644);
    node.data = typeof data === "string" ? Buffer.from(data) : data;
    node.size = node.data.length;
    dir.entries.set(name, node);
    this.touch(dir);
  }

  text(path: string): string | null {
    try {
      const node = this.need(path, "open");
      return node.kind === "file" ? Buffer.from(node.data.subarray(0, node.size)).toString("utf8") : null;
    } catch {
      return null;
    }
  }
}

const EMPTY = new Uint8Array(0);
const pathOf = (path: unknown): string => {
  if (path instanceof URL) return fileURLToPath(path);
  if (typeof path === "string") return path;
  if (path instanceof Uint8Array) return Buffer.from(path).toString();
  throw new TypeError(`sim: not a path: ${String(path)}`);
};
const bytesOf = (data: unknown, encoding?: BufferEncoding | null): Uint8Array => {
  if (typeof data === "string") return Buffer.from(data, encoding ?? "utf8");
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError("sim: only text and bytes can be written");
};
const encodingOf = (options: unknown): BufferEncoding | null =>
  typeof options === "string" ? (options as BufferEncoding) : ((options as { encoding?: BufferEncoding } | null | undefined)?.encoding ?? null);
const modeOf = (options: unknown, usual: number): number =>
  typeof options === "number" ? options : ((options as { mode?: number } | null | undefined)?.mode ?? usual);

const O = constants;
function flagsOf(flags: unknown): number {
  if (typeof flags === "number") return flags;
  const known: Record<string, number> = {
    r: O.O_RDONLY, "r+": O.O_RDWR, w: O.O_WRONLY | O.O_CREAT | O.O_TRUNC, "w+": O.O_RDWR | O.O_CREAT | O.O_TRUNC,
    wx: O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_EXCL, a: O.O_WRONLY | O.O_CREAT | O.O_APPEND,
    ax: O.O_WRONLY | O.O_CREAT | O.O_APPEND | O.O_EXCL, "a+": O.O_RDWR | O.O_CREAT | O.O_APPEND,
  };
  const found = known[String(flags ?? "r")];
  if (found === undefined) throw new Error(`sim: open flags ${String(flags)} are not simulated`);
  return found;
}

type Handle = { node: Node; path: string; at: number; append: boolean };

/** `node:fs` for one process. `later` runs the promise and callback forms: how long they take is the machine's to say. */
export function fsFor(disk: () => Disk, gate: Gate, later: <T>(work: () => T) => Promise<T>, DateClass: DateConstructor) {
  const open = new Map<number, Handle>();
  let nextFd = 10;

  const statOf = (node: Node, options?: { bigint?: boolean }) => {
    const is = (kind: Kind) => () => node.kind === kind;
    const no = () => false;
    const size = node.kind === "file" ? node.size : node.kind === "link" ? node.target.length : 64;
    const mode = node.mode | (node.kind === "dir" ? O.S_IFDIR : node.kind === "link" ? O.S_IFLNK : O.S_IFREG);
    const numbers = {
      dev: 1, ino: node.ino, mode, nlink: node.links, uid: 501, gid: 20, rdev: 0, size, blksize: 4096, blocks: Math.ceil(size / 512),
      atimeMs: node.mtime, mtimeMs: node.mtime, ctimeMs: node.ctime, birthtimeMs: node.birth,
    };
    const ns = (ms: number) => BigInt(Math.round(ms * 1000)) * 1000n;
    return {
      ...(options?.bigint
        ? { ...Object.fromEntries(Object.entries(numbers).map(([k, v]) => [k, BigInt(Math.floor(v))])), atimeNs: ns(node.mtime), mtimeNs: ns(node.mtime), ctimeNs: ns(node.ctime), birthtimeNs: ns(node.birth) }
        : numbers),
      atime: new DateClass(node.mtime), mtime: new DateClass(node.mtime), ctime: new DateClass(node.ctime), birthtime: new DateClass(node.birth),
      isFile: is("file"), isDirectory: is("dir"), isSymbolicLink: is("link"), isFIFO: no, isSocket: no, isBlockDevice: no, isCharacterDevice: no,
    };
  };
  const handle = (fd: number, syscall: string): Handle => {
    const found = open.get(fd);
    if (!found) throw fsError("EBADF", syscall);
    return found;
  };
  const read = (op: string, path: string) => void gate({ op, path, bytes: null, writes: false });
  /** A change that happens or does not: a kill or a failure before it leaves the disk as it was. */
  const change = (op: string, path: string, work: () => void) => {
    const pass = gate({ op, path, bytes: null, writes: true });
    if (pass?.keep === 0) pass.then();
    work();
    if (pass) pass.then();
  };
  const store = (op: string, target: Handle, bytes: Uint8Array, at: number | null): number => {
    const pass = gate({ op, path: target.path, bytes: bytes.length, writes: true });
    const kept = pass ? bytes.subarray(0, pass.keep) : bytes;
    const start = target.append ? target.node.size : (at ?? target.at);
    if (kept.length > 0) disk().write(target.node, kept, start);
    if (pass) pass.then();
    if (at === null) target.at = start + kept.length;
    return bytes.length;
  };

  const sync = {
    openSync(given: unknown, flags?: unknown, mode?: number): number {
      const path = pathOf(given);
      const bits = flagsOf(flags);
      const creates = (bits & O.O_CREAT) !== 0;
      let found = disk().find(path, "open", (bits & O.O_NOFOLLOW) === 0);
      if (found.node && creates && bits & O.O_EXCL) throw fsError("EEXIST", "open", path);
      if (!found.node && !creates) throw fsError("ENOENT", "open", path);
      if (found.node?.kind === "link") throw fsError("ELOOP", "open", path);
      if (found.node?.kind === "dir" && bits & (O.O_WRONLY | O.O_RDWR)) throw fsError("EISDIR", "open", path);
      if (found.node?.kind === "file" && bits & O.O_DIRECTORY) throw fsError("ENOTDIR", "open", path);
      if (!found.node || (bits & O.O_TRUNC && found.node.size > 0)) {
        change("open", path, () => {
          if (found.node) {
            found.node.data = EMPTY;
            found.node.size = 0;
            disk().touch(found.node);
          } else {
            const node = disk().node("file", modeOf(mode, 0o644));
            found.dir.entries.set(found.name, node);
            disk().touch(found.dir);
            found = { ...found, node };
          }
        });
      } else read("open", path);
      const fd = nextFd++;
      open.set(fd, { node: found.node!, path, at: 0, append: (bits & O.O_APPEND) !== 0 });
      return fd;
    },
    closeSync(fd: number): void {
      handle(fd, "close");
      open.delete(fd);
    },
    readSync(fd: number, into: NodeJS.ArrayBufferView, ...rest: unknown[]): number {
      const from = handle(fd, "read");
      read("read", from.path);
      if (from.node.kind === "dir") throw fsError("EISDIR", "read");
      const options = (typeof rest[0] === "object" && rest[0] !== null ? rest[0] : { offset: rest[0], length: rest[1], position: rest[2] }) as { offset?: number; length?: number; position?: number | bigint | null };
      const target = new Uint8Array(into.buffer, into.byteOffset, into.byteLength);
      const offset = options.offset ?? 0;
      const at = options.position === null || options.position === undefined || Number(options.position) < 0 ? null : Number(options.position);
      const start = at ?? from.at;
      const count = Math.max(0, Math.min(options.length ?? target.length - offset, target.length - offset, from.node.size - start));
      if (count > 0) target.set(from.node.data.subarray(start, start + count), offset);
      if (at === null) from.at += count;
      return count;
    },
    writeSync(fd: number, data: unknown, ...rest: unknown[]): number {
      const to = handle(fd, "write");
      if (typeof data === "string") return store("write", to, bytesOf(data), (rest[0] as number | null | undefined) ?? null);
      const bytes = bytesOf(data);
      const offset = (rest[0] as number | undefined) ?? 0;
      return store("write", to, bytes.subarray(offset, offset + ((rest[1] as number | undefined) ?? bytes.length - offset)), (rest[2] as number | null | undefined) ?? null);
    },
    fsyncSync(fd: number): void {
      change("fsync", handle(fd, "fsync").path, () => {});
    },
    fdatasyncSync(fd: number): void {
      change("fsync", handle(fd, "fsync").path, () => {});
    },
    fstatSync: (fd: number, options?: { bigint?: boolean }) => statOf(handle(fd, "fstat").node, options),
    fchmodSync(fd: number, mode: number): void {
      handle(fd, "fchmod").node.mode = mode;
    },
    ftruncateSync(fd: number, length = 0): void {
      const { node, path } = handle(fd, "ftruncate");
      change("truncate", path, () => {
        if (length > node.size) disk().write(node, new Uint8Array(length - node.size), node.size);
        node.size = length;
        disk().touch(node);
      });
    },
    truncateSync(given: unknown, length = 0): void {
      const fd = sync.openSync(given, "r+");
      try {
        sync.ftruncateSync(fd, length);
      } finally {
        open.delete(fd);
      }
    },
    readFileSync(given: unknown, options?: unknown): string | Buffer {
      const node = typeof given === "number" ? handle(given, "read").node : disk().need(pathOf(given), "open");
      read("read", typeof given === "number" ? "" : pathOf(given));
      if (node.kind === "dir") throw fsError("EISDIR", "read");
      const bytes = Buffer.from(node.data.subarray(0, node.size));
      const encoding = encodingOf(options);
      return encoding ? bytes.toString(encoding) : bytes;
    },
    writeFileSync(given: unknown, data: unknown, options?: unknown): void {
      const flag = (options as { flag?: string } | null | undefined)?.flag ?? "w";
      if (typeof given === "number") return void store("write", handle(given, "write"), bytesOf(data, encodingOf(options)), null);
      const fd = sync.openSync(given, flag, modeOf(options, 0o644));
      try {
        const bytes = bytesOf(data, encodingOf(options));
        if (bytes.length > 0) store("write", open.get(fd)!, bytes, null);
      } finally {
        open.delete(fd);
      }
    },
    appendFileSync(given: unknown, data: unknown, options?: unknown): void {
      sync.writeFileSync(given, data, { ...(typeof options === "object" ? options : { encoding: options }), flag: "a" });
    },
    existsSync(given: unknown): boolean {
      try {
        read("stat", String(given));
        return disk().find(pathOf(given), "stat").node !== undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code) return false;
        throw error;
      }
    },
    statSync(given: unknown, options?: { bigint?: boolean; throwIfNoEntry?: boolean }) {
      read("stat", pathOf(given));
      try {
        return statOf(disk().need(pathOf(given), "stat"), options);
      } catch (error) {
        if (options?.throwIfNoEntry === false && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    lstatSync(given: unknown, options?: { bigint?: boolean; throwIfNoEntry?: boolean }) {
      read("lstat", pathOf(given));
      try {
        return statOf(disk().need(pathOf(given), "lstat", false), options);
      } catch (error) {
        if (options?.throwIfNoEntry === false && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    accessSync(given: unknown, mode = O.F_OK): void {
      const node = disk().need(pathOf(given), "access");
      if (mode & O.X_OK && node.kind === "file" && !(node.mode & 0o111)) throw fsError("EPERM", "access", pathOf(given));
    },
    readdirSync(given: unknown, options?: { withFileTypes?: boolean; recursive?: boolean } | string): unknown[] {
      const path = pathOf(given);
      read("readdir", path);
      const list = (at: string, under: string): { name: string; node: Node; parent: string }[] => {
        const node = disk().need(at, "scandir");
        if (node.kind !== "dir") throw fsError("ENOTDIR", "scandir", at);
        return [...node.entries].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([name, child]) => {
          const entry = { name: under + name, node: child, parent: at };
          return typeof options === "object" && options.recursive && child.kind === "dir" ? [entry, ...list(`${at}/${name}`, `${under}${name}/`)] : [entry];
        });
      };
      const found = list(path, "");
      if (typeof options !== "object" || !options.withFileTypes) return found.map((entry) => entry.name);
      return found.map(({ name, node, parent }) => ({ ...statOf(node), name: name.slice(name.lastIndexOf("/") + 1), parentPath: parent, path: parent }));
    },
    mkdirSync(given: unknown, options?: { recursive?: boolean; mode?: number } | number): string | undefined {
      const path = pathOf(given);
      const recursive = typeof options === "object" && options?.recursive === true;
      let node: Node | undefined;
      try {
        ({ node } = disk().find(path, "mkdir"));
      } catch (error) {
        if (!recursive || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (node && (!recursive || node.kind !== "dir")) throw fsError("EEXIST", "mkdir", path);
      if (node) return undefined;
      let made: string | undefined;
      change("mkdir", path, () => {
        made = disk().folder(path, modeOf(options, 0o755));
      });
      return recursive ? made : undefined;
    },
    mkdtempSync(prefix: string): string {
      for (let n = 0; ; n++) {
        const path = `${prefix}${n.toString(36).padStart(6, "0")}`;
        if (disk().find(path, "mkdtemp").node) continue;
        sync.mkdirSync(path, { mode: 0o700 });
        return path;
      }
    },
    renameSync(given: unknown, target: unknown): void {
      const [from, to] = [pathOf(given), pathOf(target)];
      const a = disk().find(from, "rename", false);
      if (!a.node) throw fsError("ENOENT", "rename", from);
      const b = disk().find(to, "rename", false);
      if (b.node === a.node) return;
      if (b.node?.kind === "dir" && a.node.kind !== "dir") throw fsError("EISDIR", "rename", from);
      if (b.node && b.node.kind !== "dir" && a.node.kind === "dir") throw fsError("ENOTDIR", "rename", from);
      if (b.node?.kind === "dir" && b.node.entries.size > 0) throw fsError("ENOTEMPTY", "rename", from);
      change("rename", to, () => {
        a.dir.entries.delete(a.name);
        if (b.node) b.node.links -= 1;
        b.dir.entries.set(b.name, a.node!);
        disk().touch(a.dir);
        disk().touch(b.dir);
      });
    },
    unlinkSync(given: unknown): void {
      const path = pathOf(given);
      const { dir, name, node } = disk().find(path, "unlink", false);
      if (!node) throw fsError("ENOENT", "unlink", path);
      if (node.kind === "dir") throw fsError("EPERM", "unlink", path);
      change("unlink", path, () => {
        dir.entries.delete(name);
        node.links -= 1;
        disk().touch(dir);
      });
    },
    rmdirSync(given: unknown): void {
      const path = pathOf(given);
      const { dir, name, node } = disk().find(path, "rmdir", false);
      if (!node) throw fsError("ENOENT", "rmdir", path);
      if (node.kind !== "dir") throw fsError("ENOTDIR", "rmdir", path);
      if (node.entries.size > 0) throw fsError("ENOTEMPTY", "rmdir", path);
      change("rmdir", path, () => {
        dir.entries.delete(name);
        disk().touch(dir);
      });
    },
    rmSync(given: unknown, options?: { recursive?: boolean; force?: boolean }): void {
      const path = pathOf(given);
      let node: Node | undefined;
      try {
        ({ node } = disk().find(path, "rm", false));
        if (!node) throw fsError("ENOENT", "rm", path);
      } catch (error) {
        if (options?.force && (error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      if (node.kind !== "dir") return sync.unlinkSync(path);
      if (!options?.recursive) throw fsError("EISDIR", "rm", path);
      // One call for each entry, as the system does it: a kill leaves the folder half gone.
      for (const name of [...node.entries.keys()]) sync.rmSync(`${path}/${name}`, options);
      sync.rmdirSync(path);
    },
    linkSync(given: unknown, target: unknown): void {
      const node = disk().need(pathOf(given), "link", false);
      const { dir, name, node: there } = disk().find(pathOf(target), "link", false);
      if (there) throw fsError("EEXIST", "link", pathOf(given));
      change("link", pathOf(target), () => {
        dir.entries.set(name, node);
        node.links += 1;
        disk().touch(dir);
      });
    },
    symlinkSync(target: unknown, given: unknown): void {
      const { dir, name, node: there } = disk().find(pathOf(given), "symlink", false);
      if (there) throw fsError("EEXIST", "symlink", pathOf(given));
      change("symlink", pathOf(given), () => {
        const node = disk().node("link", 0o777);
        node.target = pathOf(target);
        dir.entries.set(name, node);
        disk().touch(dir);
      });
    },
    readlinkSync(given: unknown): string {
      const node = disk().need(pathOf(given), "readlink", false);
      if (node.kind !== "link") throw fsError("EINVAL", "readlink", pathOf(given));
      return node.target;
    },
    copyFileSync(given: unknown, target: unknown, mode = 0): void {
      sync.writeFileSync(target, sync.readFileSync(given), { flag: mode & O.COPYFILE_EXCL ? "wx" : "w" });
    },
    chmodSync(given: unknown, mode: number): void {
      disk().need(pathOf(given), "chmod").mode = mode;
    },
    utimesSync(given: unknown, _atime: unknown, mtime: number | string | Date): void {
      const node = disk().need(pathOf(given), "utime");
      node.mtime = typeof mtime === "object" ? mtime.getTime() : Number(mtime) * 1000;
    },
    realpathSync: Object.assign(realpath, { native: realpath }),
    statfsSync: () => ({ type: 26, bsize: 4096, blocks: 1e8, bfree: 5e7, bavail: 5e7, files: 1e9, ffree: 1e9 }),
    opendirSync(given: unknown) {
      const entries = sync.readdirSync(given, { withFileTypes: true });
      return {
        path: pathOf(given),
        readSync: () => entries.shift() ?? null,
        read: () => later(() => entries.shift() ?? null),
        closeSync: () => {},
        close: () => later(() => {}),
        async *[Symbol.asyncIterator]() {
          while (entries.length > 0) yield await later(() => entries.shift());
        },
      };
    },
  };
  function realpath(given: unknown): string {
    read("realpath", pathOf(given));
    const { node, real } = disk().find(pathOf(given), "realpath");
    if (!node) throw fsError("ENOENT", "realpath", pathOf(given));
    return real;
  }

  const file = (fd: number) => ({
    fd,
    read: (into?: unknown, ...rest: unknown[]) => later(() => {
      const options = (into && !ArrayBuffer.isView(into) ? into : null) as { buffer?: NodeJS.ArrayBufferView } | null;
      const buffer = options ? (options.buffer ?? Buffer.alloc(16384)) : ((into as NodeJS.ArrayBufferView | undefined) ?? Buffer.alloc(16384));
      return { bytesRead: options ? sync.readSync(fd, buffer, options) : sync.readSync(fd, buffer, ...rest), buffer };
    }),
    write: (data: unknown, ...rest: unknown[]) => later(() => ({ bytesWritten: sync.writeSync(fd, data, ...rest), buffer: data })),
    readFile: (options?: unknown) => later(() => sync.readFileSync(fd, options)),
    writeFile: (data: unknown, options?: unknown) => later(() => sync.writeFileSync(fd, data, options)),
    appendFile: (data: unknown, options?: unknown) => later(() => sync.writeFileSync(fd, data, options)),
    stat: (options?: { bigint?: boolean }) => later(() => sync.fstatSync(fd, options)),
    truncate: (length?: number) => later(() => sync.ftruncateSync(fd, length)),
    chmod: (mode: number) => later(() => sync.fchmodSync(fd, mode)),
    sync: () => later(() => sync.fsyncSync(fd)),
    datasync: () => later(() => sync.fsyncSync(fd)),
    close: () => later(() => sync.closeSync(fd)),
    [Symbol.asyncDispose]: () => later(() => sync.closeSync(fd)),
  });

  type Sync = Record<string, (...args: unknown[]) => unknown>;
  const calls = sync as unknown as Sync;
  const promises: Record<string, unknown> = { constants, open: (path: unknown, flags?: unknown, mode?: number) => later(() => file(sync.openSync(path, flags, mode))) };
  const callbacks: Record<string, unknown> = {};
  for (const name of Object.keys(sync)) {
    const plain = name.slice(0, -4);
    promises[plain] ??= (...args: unknown[]) => later(() => calls[name]!(...args));
    callbacks[plain] = (...args: unknown[]) => {
      const done = args.pop() as (error: unknown, value?: unknown) => void;
      later(() => calls[name]!(...args)).then((value) => done(null, value), (error) => done(error));
    };
  }
  const fs: Record<string, unknown> = {
    ...sync,
    ...callbacks,
    constants,
    promises,
    /** Nothing outside the Inbox changes its files here, so a watcher has nothing to say. */
    watch: () => ({ close() {}, on() { return this; }, once() { return this; }, off() { return this; }, unref() { return this; }, ref() { return this; } }),
    createReadStream: (path: unknown, options?: { start?: number; end?: number }) =>
      Readable.from((async function* () {
        const bytes = await later(() => sync.readFileSync(path) as Buffer);
        yield bytes.subarray(options?.start ?? 0, options?.end === undefined ? undefined : options.end + 1);
      })()),
    createWriteStream: (path: unknown, options?: { flags?: string; mode?: number }) => {
      const fd = sync.openSync(path, options?.flags ?? "w", options?.mode);
      return new Writable({
        write: (chunk, _encoding, done) => void later(() => sync.writeSync(fd, chunk)).then(() => done(), done),
        final: (done) => void later(() => sync.closeSync(fd)).then(() => done(), done),
      });
    },
  };
  return { fs, promises };
}
