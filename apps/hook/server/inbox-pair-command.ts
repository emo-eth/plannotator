/** `plannotator inbox pair --agent <name>`: never put the pairing in argv or print it, even on a refusal. */
import { hasHelpFlag } from "./cli";
import { saveInboxAgentPairing, takeInboxAgentFlag } from "./inbox-agent-profile";
import { writeWholeToStdout } from "./write-whole-stdout";

const USAGE = [
  "Usage: plannotator inbox pair --agent <name> < pairing-file",
  "",
  "Read a cloud agent's pairing string from stdin and save it in <data dir>/agents/<name>.pairing.",
  "Pairing the same name again replaces it. Prints only the name and path.",
  "Use a different name for each agent. Profiles do not keep secrets from the same OS user.",
  "",
  "Then run plannotator inbox call whoami --agent <name>, or export PLANNOTATOR_AGENT=<name>.",
  "The flag wins. Do not set PLANNOTATOR_PAIRING as well.",
].join("\n");

export async function runInboxPairCommand(args: string[], dataDir: string): Promise<number> {
  if (hasHelpFlag(args)) {
    await writeWholeToStdout(`${USAGE}\n`);
    return 0;
  }
  const flag = takeInboxAgentFlag(args);
  if (!flag.ok || !flag.agent || args.length) {
    process.stderr.write("invalid_agent_name: Give only --agent <name> (1 to 64 letters, digits, _ or -, starting with a letter or digit). Pass the pairing on stdin.\n");
    return 2;
  }
  let text: string;
  try {
    text = await Bun.stdin.text();
  } catch {
    process.stderr.write("invalid_pairing: Could not read the pairing string from stdin.\n");
    return 2;
  }
  const saved = saveInboxAgentPairing(dataDir, flag.agent, text);
  if (!saved.ok) {
    process.stderr.write(`${saved.code}: ${saved.message}\n`);
    return saved.exit;
  }
  await writeWholeToStdout(`${JSON.stringify({ agent: flag.agent, saved: saved.path })}\n`);
  return 0;
}
