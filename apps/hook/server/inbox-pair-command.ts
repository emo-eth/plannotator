/**
 * `plannotator inbox pair --agent <name>`: save a pairing string as one
 * agent's named profile (GRO-322), so many cloud agents on one computer can
 * each keep their own pairing without a `PLANNOTATOR_PAIRING` line in every
 * command.
 *
 * The string is read from stdin only, never from the arguments: an argument
 * would show in the shell's history and in `ps`. It is checked with
 * `decodeInboxAgentPairing` before anything is written, so a cut-off or
 * changed string leaves no profile behind. Pairing the same name again
 * replaces it (a new pairing string for the same agent).
 *
 * stdout: one line, `{"agent":"<name>","saved":"<path>"}`, and never the
 * string. Exit 0 saved, 2 a bad name or no whole pairing string on stdin.
 */

import { hasHelpFlag } from "./cli";
import { isInboxAgentName, saveInboxAgentPairing } from "./inbox-agent-profile";
import { writeWholeToStdout } from "./write-whole-stdout";

export const INBOX_PAIR_USAGE = [
  "Usage:",
  "  plannotator inbox pair --agent <name> < <file with the pairing string>",
  "",
  "Save a pairing string as one cloud agent's named profile on this computer. Reads the",
  "string from stdin only, never from the arguments, so it never shows in the shell's",
  "history or in the process list, and never prints it.",
  "Writes <data dir>/agents/<name>.pairing (folder 0700, file 0600); pairing the same name",
  "again replaces the profile.",
  "",
  "Then run every command with --agent <name>, or export PLANNOTATOR_AGENT=<name>. The flag",
  "wins over the variable. A selected agent with no profile is refused, and so is an agent",
  "selected while PLANNOTATOR_PAIRING is set: no fallback, ever.",
  "",
  'Prints {"agent":"<name>","saved":"<path>"}. Exit 0 saved, 2 bad usage or a bad string.',
].join("\n");

export interface InboxPairCommandDeps {
  dataDir: string;
  /** Default: this process's stdin, waited for whole. */
  stdin?: () => Promise<string>;
  /** Default: stdout, waited for, so the line reaches a pipe whole before the process exits. */
  out?: (text: string) => void | Promise<void>;
  err?: (text: string) => void;
}

/** Run `plannotator inbox pair …`; resolves to the exit code. */
export async function runInboxPairCommand(argv: readonly string[], deps: InboxPairCommandDeps): Promise<number> {
  const out = deps.out ?? writeWholeToStdout;
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  if (hasHelpFlag([...argv])) {
    await out(`${INBOX_PAIR_USAGE}\n`);
    return 0;
  }
  let name: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg !== "--agent" && !arg.startsWith("--agent=")) {
      err(`invalid_agent_name: pair takes only --agent <name>, not ${JSON.stringify(arg)}.\n`);
      return 2;
    }
    const value = arg === "--agent" ? argv[++i] : arg.slice("--agent=".length);
    if (value === undefined) {
      err("invalid_agent_name: --agent takes a name, as in --agent my-bot.\n");
      return 2;
    }
    if (name !== null) {
      err("invalid_agent_name: --agent is given twice: name one agent.\n");
      return 2;
    }
    name = value;
  }
  if (name === null) {
    err("invalid_agent_name: pair needs --agent <name>, as in --agent my-bot.\n");
    return 2;
  }
  if (!isInboxAgentName(name)) {
    err(`invalid_agent_name: Agent names are 1 to 64 letters, digits, "_" and "-", starting with a letter or digit, not ${JSON.stringify(name)}.\n`);
    return 2;
  }
  let text: string;
  try {
    text = await (deps.stdin ?? (() => Bun.stdin.text()))();
  } catch (error) {
    err(`invalid_pairing: stdin could not be read: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (!text.trim()) {
    err("invalid_pairing: stdin had no pairing string. Pass it on stdin: plannotator inbox pair --agent <name> < <file with the pairing string>\n");
    return 2;
  }
  const saved = saveInboxAgentPairing({ name, pairing: text, dataDir: deps.dataDir });
  if (!saved.ok) {
    err(`${saved.code}: ${saved.message}\n`);
    return saved.exit;
  }
  await out(`${JSON.stringify({ agent: name, saved: saved.path })}\n`);
  return 0;
}
