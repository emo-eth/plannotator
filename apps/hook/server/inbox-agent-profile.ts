/**
 * A named pairing profile for a paired cloud agent (GRO-322): many agents can
 * share one computer, so each keeps its pairing string in
 * `<data dir>/agents/<name>.pairing` instead of a `PLANNOTATOR_PAIRING` line in
 * every command, and runs its commands with `--agent <name>` or
 * `PLANNOTATOR_AGENT=<name>`.
 *
 * Resolution happens once, at the CLI entry (`index.ts`), and is handed to the
 * paired code as `PLANNOTATOR_PAIRING` (or the env object those commands get),
 * so no paired code path changes. The rules:
 *
 *  - The flag wins over the variable; a name is
 *    `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`, so it can never leave `agents/`.
 *  - A selected agent with no profile is refused (`agent_not_paired`): there is
 *    no fallback, never `PLANNOTATOR_PAIRING`, the default, or another profile.
 *  - A selected agent beside `PLANNOTATOR_PAIRING` is refused (`agent_conflict`):
 *    two sources would make the call silently the wrong agent's.
 *  - A profile that another user can read, that is not a regular file, or that
 *    cannot be read is refused unread (`agent_profile_unsafe`).
 *
 * `plannotator inbox pair --agent <name>` writes one; see inbox-pair-command.ts.
 */

import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { decodeInboxAgentPairing } from "@plannotator/shared/inbox/agent-pairing";

/** The variable that selects an agent's profile, as `--agent <name>` does. The flag wins. */
export const PLANNOTATOR_AGENT_ENV = "PLANNOTATOR_AGENT";
/** The folder of profiles, under the data dir. */
export const INBOX_AGENTS_DIR = "agents";
/** A name that stays inside `agents/`: no slash, dot or space, so no traversal. */
export const INBOX_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * The `inbox` subcommands with a paired path today (they read `PLANNOTATOR_PAIRING`):
 * `call`, its sugar (`pulls`, `steps`), and the window routes (`projects`, `rows`,
 * `icon`, `export-decisions`, `canvas`, `capability`).
 */
export const INBOX_PAIRED_SUBCOMMANDS: Readonly<Record<string, true>> = {
  call: true,
  projects: true,
  rows: true,
  icon: true,
  "export-decisions": true,
  canvas: true,
  capability: true,
  pulls: true,
  steps: true,
};

/** A refusal prints as `<code>: <message>` on stderr, and exits with `exit`. */
export interface InboxAgentRefusal {
  ok: false;
  code: string;
  message: string;
  exit: number;
}

export type InboxAgentAnswer<T> = ({ ok: true } & T) | InboxAgentRefusal;

/** Reading a profile, injected by tests; the real ones are the file's own. */
export interface InboxAgentReadDeps {
  lstat?: (path: string) => Stats;
  stat?: (path: string) => Stats;
  readFile?: (path: string) => string;
}

/** Writing a profile, injected by tests. */
export interface InboxAgentWriteDeps {
  mkdir?: (path: string, options: { recursive: true; mode: number }) => unknown;
  chmod?: (path: string, mode: number) => void;
  stat?: (path: string) => Stats;
  writeFile?: (path: string, data: string, options: { mode: number; encoding: "utf8" }) => void;
  rename?: (from: string, to: string) => void;
  rm?: (path: string, options: { force: true }) => void;
}

export function isInboxAgentName(name: string): boolean {
  return INBOX_AGENT_NAME.test(name);
}

/** `<data dir>/agents/<name>.pairing`; `name` must have passed `isInboxAgentName`. */
export function inboxAgentProfilePath(dataDir: string, name: string): string {
  return join(dataDir, INBOX_AGENTS_DIR, `${name}.pairing`);
}

/** The pairing profile a command's `--agent <name>` or `PLANNOTATOR_AGENT` selects. */
export type InboxAgentCommand = {
  /** Where `--agent` may start in argv, or null where the command's `--agent` means another thing. */
  scanFrom: number | null;
};

/**
 * The commands that today read `PLANNOTATOR_PAIRING`, and so may select a
 * profile. `plannotator routine --agent <harness>` is in: the variable selects
 * its profile, but its own `--agent` names the harness and is left alone.
 */
export function inboxAgentCommandOf(argv: readonly string[]): InboxAgentCommand | null {
  if (argv[0] === "card") return { scanFrom: 1 };
  if (argv[0] === "routine") return { scanFrom: null };
  if (argv[0] === "inbox" && argv[1] !== undefined && Object.hasOwn(INBOX_PAIRED_SUBCOMMANDS, argv[1])) return { scanFrom: 2 };
  return null;
}

/**
 * Take `--agent <name>` (or `--agent=<name>`) out of argv at or after `from`.
 * A flag given twice is a usage error, never a guess. Without the flag,
 * `agent` is null and argv is unchanged.
 */
export function takeInboxAgentFlag(argv: readonly string[], from: number): InboxAgentAnswer<{ argv: string[]; agent: string | null }> {
  const kept: string[] = [];
  let agent: string | null = null;
  const set = (value: string): InboxAgentRefusal | null => {
    if (agent !== null) return { ok: false, exit: 2, code: "invalid_agent_name", message: "--agent is given twice: name one agent." };
    agent = value;
    return null;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (i < from || !(arg === "--agent" || arg.startsWith("--agent="))) {
      kept.push(arg);
      continue;
    }
    const value = arg === "--agent" ? argv[i + 1] : arg.slice("--agent=".length);
    if (value === undefined || value.startsWith("--")) return { ok: false, exit: 2, code: "invalid_agent_name", message: "--agent takes a name, as in --agent my-bot." };
    const refused = set(value);
    if (refused) return refused;
    if (arg === "--agent") i++;
  }
  return { ok: true, argv: kept, agent };
}

/**
 * The pairing string of the profile `agent` names, or the refusal. It never
 * reads a profile that another user could read, and never falls back to
 * `PLANNOTATOR_PAIRING`.
 */
export function readInboxAgentPairing(options: {
  agent: string;
  dataDir: string;
  env: Record<string, string | undefined>;
  deps?: InboxAgentReadDeps;
}): InboxAgentAnswer<{ pairing: string; path: string }> {
  const { agent, dataDir, env } = options;
  if (!isInboxAgentName(agent)) {
    return { ok: false, exit: 2, code: "invalid_agent_name", message: `Agent names are 1 to 64 letters, digits, "_" and "-", starting with a letter or digit, not ${JSON.stringify(agent)}.` };
  }
  if (env.PLANNOTATOR_PAIRING) {
    return {
      ok: false,
      exit: 2,
      code: "agent_conflict",
      message: `Agent "${agent}" is selected, and PLANNOTATOR_PAIRING is set too. Use one: unset PLANNOTATOR_PAIRING to use the agent's profile.`,
    };
  }
  const path = inboxAgentProfilePath(dataDir, agent);
  const lstat = options.deps?.lstat ?? lstatSync;
  let stats: Stats;
  try {
    stats = lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: false, exit: 1, code: "agent_not_paired", message: `No pairing for agent "${agent}" at ${path}. Run: plannotator inbox pair --agent ${agent} < <file with the pairing string>` };
    }
    return { ok: false, exit: 1, code: "agent_profile_unsafe", message: `The pairing profile for agent "${agent}" at ${path} cannot be read: ${error instanceof Error ? error.message : String(error)}.` };
  }
  if (!stats.isFile()) {
    return { ok: false, exit: 1, code: "agent_profile_unsafe", message: `${path} is not a regular file. A pairing profile is a plain file, mode 0600: plannotator inbox pair --agent ${agent} < <file with the pairing string>` };
  }
  if ((stats.mode & 0o077) !== 0) {
    return { ok: false, exit: 1, code: "agent_profile_unsafe", message: `${path} has mode ${(stats.mode & 0o777).toString(8).padStart(3, "0")}, and other users can read it. Refused unread: run chmod 600 ${path}, or pair the agent again.` };
  }
  let text: string;
  try {
    text = (options.deps?.readFile ?? ((file: string) => readFileSync(file, "utf8")))(path);
  } catch (error) {
    return { ok: false, exit: 1, code: "agent_profile_unsafe", message: `The pairing profile for agent "${agent}" at ${path} cannot be read: ${error instanceof Error ? error.message : String(error)}.` };
  }
  const pairing = text.trim();
  if (!decodeInboxAgentPairing(pairing)) {
    return { ok: false, exit: 1, code: "agent_profile_invalid", message: `${path} does not hold a whole pairing string from the Inbox. Run: plannotator inbox pair --agent ${agent} < <file with the pairing string>` };
  }
  return { ok: true, pairing, path };
}

/**
 * What the CLI entry does with argv and the environment, without side effects:
 * the argv it should carry on with, and the pairing string to put in
 * `PLANNOTATOR_PAIRING` (`undefined`: leave today's behavior alone). A refusal
 * is printed as `<code>: <message>` and exits with `exit`.
 *
 * `--help` never needs a profile: an agent can read what the command takes
 * before it pairs.
 */
export function resolveInboxAgentSelection(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  dataDir: string,
  deps?: InboxAgentReadDeps,
): InboxAgentAnswer<{ argv: string[]; pairing?: string }> {
  const command = inboxAgentCommandOf(argv);
  if (!command) return { ok: true, argv: [...argv] };
  let rest = [...argv];
  let agent: string | null = null;
  if (command.scanFrom !== null) {
    const taken = takeInboxAgentFlag(argv, command.scanFrom);
    if (!taken.ok) return taken;
    rest = taken.argv;
    agent = taken.agent;
  }
  if (agent === null) {
    const named = env[PLANNOTATOR_AGENT_ENV]?.trim();
    agent = named ? named : null;
  }
  if (agent === null) return { ok: true, argv: rest };
  if (rest.includes("--help") || rest.includes("-h")) return { ok: true, argv: rest };
  const read = readInboxAgentPairing({ agent, dataDir, env, ...(deps ? { deps } : {}) });
  if (!read.ok) return read;
  return { ok: true, argv: rest, pairing: read.pairing };
}

/**
 * Save `pairing` as agent `name`'s profile: the folder 0700, the file 0600, and
 * an atomic write (a temp file in the same folder, then a rename), so a reader
 * never sees half a string. Pairing the same name again replaces it.
 */
export function saveInboxAgentPairing(options: {
  name: string;
  pairing: string;
  dataDir: string;
  deps?: InboxAgentWriteDeps;
}): InboxAgentAnswer<{ path: string }> {
  const { name, dataDir } = options;
  if (!isInboxAgentName(name)) {
    return { ok: false, exit: 2, code: "invalid_agent_name", message: `Agent names are 1 to 64 letters, digits, "_" and "-", starting with a letter or digit, not ${JSON.stringify(name)}.` };
  }
  const pairing = options.pairing.trim();
  if (!decodeInboxAgentPairing(pairing)) {
    return { ok: false, exit: 2, code: "invalid_pairing", message: "The text on stdin is not a whole pairing string from the Inbox: it is cut off or changed, or has spaces or line breaks in it. Copy it again, whole (it starts with plannotator-pairing-), and give it on stdin." };
  }
  const deps = options.deps ?? {};
  const dir = join(dataDir, INBOX_AGENTS_DIR);
  const path = inboxAgentProfilePath(dataDir, name);
  const temp = join(dir, `.${name}.${randomUUID()}.tmp`);
  try {
    (deps.mkdir ?? ((folder, folderOptions) => mkdirSync(folder, folderOptions)))(dir, { recursive: true, mode: 0o700 });
    const stats = (deps.stat ?? statSync)(dir);
    if ((stats.mode & 0o077) !== 0) (deps.chmod ?? chmodSync)(dir, 0o700);
    (deps.writeFile ?? ((file, data, fileOptions) => writeFileSync(file, data, fileOptions)))(temp, pairing, { mode: 0o600, encoding: "utf8" });
    (deps.chmod ?? chmodSync)(temp, 0o600);
    (deps.rename ?? renameSync)(temp, path);
  } catch (error) {
    try {
      (deps.rm ?? ((file) => rmSync(file, { force: true })))(temp, { force: true });
    } catch {
      // The temp file may never have been made: only the original error matters.
    }
    return { ok: false, exit: 1, code: "agent_profile_write_failed", message: `The pairing for agent "${name}" could not be saved at ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: true, path };
}
