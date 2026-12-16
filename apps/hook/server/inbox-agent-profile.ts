/** A cloud agent's named pairing. The name selects a file, never an identity to send to the Inbox. */
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getPlannotatorDataDir } from "@plannotator/shared/data-dir";
import { decodeInboxAgentPairing } from "@plannotator/shared/inbox/agent-pairing";
import { hasHelpFlag } from "./cli";
import { parseRoutineCommand } from "./routine-command";

const PAIRED: Record<string, true> = {
  call: true, pulls: true, steps: true, projects: true, rows: true, icon: true,
  "export-decisions": true, canvas: true, capability: true, swarm: true,
};
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const BAD_NAME = { ok: false, exit: 2, code: "invalid_agent_name", message: "Give one --agent <name>: 1 to 64 letters, digits, _ or -, starting with a letter or digit." } as const;
type Answer<T> = ({ ok: true } & T) | { ok: false; exit: number; code: string; message: string };

const isAgentFlag = (arg: string) => arg === "--agent" || arg.startsWith("--agent=");

/** Remove just the profile flag from the CLI's own arguments. Never echo a bad argument: it could be the pairing. */
export function takeInboxAgentFlag(args: string[]): Answer<{ agent?: string }> {
  const i = args.findIndex(isAgentFlag);
  if (i < 0) return { ok: true };
  const separate = args[i] === "--agent";
  const agent = separate ? args[i + 1] : args[i].slice("--agent=".length);
  if (!agent || !NAME.test(agent)) return BAD_NAME;
  args.splice(i, separate ? 2 : 1);
  if (args.some(isAgentFlag)) return BAD_NAME;
  return { ok: true, agent };
}

/** Only commands with a paired path take a profile. Routine's own --agent names the harness. */
export function resolveInboxAgentSelection(args: string[], env: Record<string, string | undefined>, dataDir = getPlannotatorDataDir): Answer<{ pairing?: string; pairedHelp?: boolean }> {
  const routine = args[0] === "routine";
  const card = args[0] === "card";
  if (!routine && !card && !(args[0] === "inbox" && Object.hasOwn(PAIRED, args[1]))) return { ok: true };
  let agent = env.PLANNOTATOR_AGENT;
  if (!routine) {
    const flag = takeInboxAgentFlag(args);
    if (!flag.ok) return flag;
    agent = flag.agent ?? agent;
  }
  if (agent === undefined) return { ok: true };
  // A value such as `routine create --prompt --help` is not a request for help.
  if (card && (args[1] === "--help" || args[1] === "-h")) return { ok: true };
  if (hasHelpFlag(args)) {
    if (routine && parseRoutineCommand(args.slice(1), process.cwd()).kind === "help") return { ok: true };
    if (args[0] === "inbox") return { ok: true, pairedHelp: args[1] === "call" };
  }
  if (!NAME.test(agent)) return BAD_NAME;
  if (env.PLANNOTATOR_PAIRING !== undefined) {
    return { ok: false, exit: 2, code: "agent_conflict", message: "Unset PLANNOTATOR_PAIRING to use a named agent, or leave out --agent and PLANNOTATOR_AGENT." };
  }
  return readProfile(dataDir(), agent);
}

function readProfile(dataDir: string, agent: string): Answer<{ pairing: string }> {
  const dir = join(dataDir, "agents");
  const path = join(dir, `${agent}.pairing`);
  const again = `Run plannotator inbox pair --agent ${agent} with the pairing string on stdin.`;
  const unsafe = { ok: false, exit: 1, code: "agent_profile_unsafe", message: `${path} must be a private, regular file (mode 0600), not a link. ${again}` } as const;
  try {
    const folder = lstatSync(dir);
    if (!folder.isDirectory() || (process.platform !== "win32" && (folder.mode & 0o022) !== 0)) return unsafe;
    if (!lstatSync(path).isFile()) return unsafe;
    // Check the file we actually read, not just the name we looked up before opening it.
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || (process.platform !== "win32" && ((file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()))) return unsafe;
      const pairing = readFileSync(fd, "utf8").trim();
      if (!decodeInboxAgentPairing(pairing)) return { ok: false, exit: 1, code: "agent_profile_invalid", message: `${path} does not hold a whole pairing string. ${again}` };
      return { ok: true, pairing };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, exit: 1, code: "agent_not_paired", message: `No pairing for agent "${agent}" at ${path}. ${again}` };
    return unsafe;
  }
}

/** A new file beside the old one, so even two agents pairing at once never leave half a string. */
export function saveInboxAgentPairing(dataDir: string, agent: string, text: string): Answer<{ path: string }> {
  if (!NAME.test(agent)) return BAD_NAME;
  const pairing = text.trim();
  if (!decodeInboxAgentPairing(pairing)) return { ok: false, exit: 2, code: "invalid_pairing", message: "Give the whole pairing string from the Inbox on stdin." };
  const dir = join(dataDir, "agents");
  const path = join(dir, `${agent}.pairing`);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const folder = lstatSync(dir);
    if (!folder.isDirectory() || lstatSync(path, { throwIfNoEntry: false })?.isFile() === false) {
      return { ok: false, exit: 1, code: "agent_profile_unsafe", message: `Use a regular file in the agents folder, not a link: ${path}.` };
    }
    if (process.platform !== "win32" && (folder.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
    try {
      writeFileSync(temp, pairing, { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    return { ok: true, path };
  } catch {
    return { ok: false, exit: 1, code: "agent_profile_write_failed", message: `Could not save the pairing at ${path}.` };
  }
}
