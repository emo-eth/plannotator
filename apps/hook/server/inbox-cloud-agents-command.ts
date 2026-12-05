/**
 * `plannotator inbox cloud-agents [set <agent> <project> | clear <agent>]`: which project each paired cloud agent owns
 * (GRO-324), from a script. A person's reply in a thread of a project a cloud agent owns wakes that agent, whoever
 * wrote the thread or was addressed; an agent with none owns only its own place project. So a deploy step maps a
 * project to the bot that answers in it by name: `plannotator inbox cloud-agents set saddler saddle`.
 *
 * A thin client over the routes the window uses on this computer's listener (`GET /api/inbox/cloud-agents`,
 * `POST /api/inbox/cloud-agents/:session/project`), starting a stopped Inbox detached as `plannotator card` does. An
 * agent is named by its name or session, a project by its name or id; a name that matches more than one is an error.
 *
 * stdout: the list and a text answer, or JSON with --json. A refusal goes to stderr as `<code>: <message>` and exits
 * 1; bad usage exits 2.
 */

import { inboxEnsureFailedWords, type InboxRegistryEntry } from "@plannotator/shared/inbox/registry";
import type { InboxCloudAgentView } from "@plannotator/core/inbox-cloud";
import { hasHelpFlag, INBOX_CLOUD_AGENTS_USAGE } from "./cli";
import { localRouteFetch, type InboxRouteFetch } from "./inbox-route-fetch";
import { writeWholeToStdout } from "./write-whole-stdout";

/** One request never waits longer: a wedged Inbox must not hang the deploy step. */
const REQUEST_TIMEOUT_MS = 30_000;

export type ParsedCloudAgentsCommand =
  | { ok: true; op: "list" }
  | { ok: true; op: "set"; agent: string; project: string }
  | { ok: true; op: "clear"; agent: string }
  | { ok: false; error: string };

export function parseCloudAgentsCommand(argv: readonly string[]): ParsedCloudAgentsCommand {
  const [op, ...rest] = argv;
  if (op === undefined) return { ok: true, op: "list" };
  if (op === "set") {
    if (rest.length !== 2 || rest.some((arg) => arg.startsWith("--"))) return { ok: false, error: "inbox cloud-agents set takes: <agent> <project>." };
    return { ok: true, op: "set", agent: rest[0]!, project: rest[1]! };
  }
  if (op === "clear") {
    if (rest.length !== 1 || rest[0]!.startsWith("--")) return { ok: false, error: "inbox cloud-agents clear takes one agent." };
    return { ok: true, op: "clear", agent: rest[0]! };
  }
  return { ok: false, error: `Unknown inbox cloud-agents command: ${op}` };
}

interface ProjectEntry {
  id: string;
  name: string;
}

interface Answer {
  status: number;
  body: Record<string, unknown> | null;
}

export interface CloudAgentsCommandDeps {
  json: boolean;
  ensureRunning: () => Promise<InboxRegistryEntry>;
  /** This program as a shell line, for the hint the answer prints. Default `plannotator`. */
  self?: string;
  out?: (text: string) => void | Promise<void>;
  err?: (text: string) => void;
  /** Tests: how long one request may take. */
  timeoutMs?: number;
  /** A route other than this computer's listener (tests). */
  fetchRoute?: InboxRouteFetch;
}

const agentLine = (agent: InboxCloudAgentView): string =>
  `${agent.name}  ${agent.session}  ${agent.project ? `owns ${agent.project.name}  ${agent.project.id}` : "owns no project: only its own place project wakes it"}`;

function listText(agents: readonly InboxCloudAgentView[], self: string): string {
  if (agents.length === 0) return "No cloud agent is paired yet.\n";
  return `${agents.map(agentLine).join("\n")}\n\nSet one: ${self} inbox cloud-agents set <agent> <project>\n`;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Run `plannotator inbox cloud-agents …`; resolves to the exit code. */
export async function runInboxCloudAgentsCommand(argv: readonly string[], deps: CloudAgentsCommandDeps): Promise<number> {
  const out = deps.out ?? writeWholeToStdout;
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  const self = deps.self ?? "plannotator";
  const usage = INBOX_CLOUD_AGENTS_USAGE;
  if (hasHelpFlag([...argv])) {
    await out(`${usage}\n`);
    return 0;
  }
  // --json is a flag of the command, not of one of its operations.
  const flags = argv.filter((arg) => arg.startsWith("--"));
  const unknown = flags.find((flag) => flag !== "--json");
  if (unknown) {
    err(`Unknown inbox cloud-agents option: ${unknown}\n${usage}\n`);
    return 2;
  }
  const parsed = parseCloudAgentsCommand(argv.filter((arg) => arg !== "--json"));
  if (!parsed.ok) {
    err(`${parsed.error}\n${usage}\n`);
    return 2;
  }
  const refused = (code: string, message: string) => {
    err(`${code}: ${message}\n`);
    return 1;
  };
  let route: InboxRouteFetch;
  if (deps.fetchRoute) route = deps.fetchRoute;
  else {
    let entry: InboxRegistryEntry;
    try {
      entry = await deps.ensureRunning();
    } catch (error) {
      err(`${inboxEnsureFailedWords(error)}\n`);
      return 1;
    }
    route = localRouteFetch(entry.port, deps.timeoutMs ?? REQUEST_TIMEOUT_MS);
  }
  const request = async (path: string, post?: Record<string, unknown>): Promise<Answer> => {
    const response = await route(path, post ? { method: "POST", body: JSON.stringify(post) } : undefined);
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: response.status, body };
  };
  try {
    const listed = await request("/api/inbox/cloud-agents");
    const agents = listed.body?.agents as InboxCloudAgentView[] | undefined;
    const projects = listed.body?.projects as ProjectEntry[] | undefined;
    if (listed.status !== 200 || !agents) {
      const code = listed.body?.code;
      // `not_found` (not `cloud_agent_not_found`) means no such route: an Inbox from before this command.
      if (code === "not_found") return refused("not_supported", "This Plannotator Inbox is older than this command and cannot set an agent's project. Tell the person to update it.");
      return refused(typeof code === "string" ? code : "inbox_error", String(listed.body?.error ?? "Plannotator Inbox did not list its cloud agents."));
    }
    if (parsed.op === "list") {
      await out(deps.json ? `${JSON.stringify({ agents, projects: projects ?? [] }, null, 2)}\n` : listText(agents, self));
      return 0;
    }
    const named = agents.filter((agent) => agent.session === parsed.agent || sameName(agent.name, parsed.agent));
    if (named.length === 0) return refused("cloud_agent_not_found", `No cloud agent named ${parsed.agent}. Run '${self} inbox cloud-agents' for the names.`);
    if (named.length > 1) return refused("validation_error", `${parsed.agent} names ${named.length} cloud agents (${named.map((agent) => agent.session).join(", ")}): use one's session.`);
    const agent = named[0]!;
    let projectId: string | null = null;
    if (parsed.op === "set") {
      const found = (projects ?? []).filter((project) => project.id === parsed.project || sameName(project.name, parsed.project));
      if (found.length === 0) return refused("project_not_found", `No project named ${parsed.project}. Run '${self} inbox projects' for the names and ids.`);
      if (found.length > 1) return refused("validation_error", `${parsed.project} names ${found.length} projects (${found.map((project) => project.id).join(", ")}): use one's id.`);
      projectId = found[0]!.id;
    }
    const answer = await request(`/api/inbox/cloud-agents/${encodeURIComponent(agent.session)}/project`, { project_id: projectId });
    const shown = answer.body?.agent as InboxCloudAgentView | undefined;
    if (answer.status !== 200 || !shown) {
      return refused(typeof answer.body?.code === "string" ? answer.body.code : "inbox_error", String(answer.body?.error ?? `The Inbox answered ${answer.status}. Nothing changed.`));
    }
    await out(
      deps.json
        ? `${JSON.stringify(answer.body, null, 2)}\n`
        : shown.project
          ? `${shown.name} owns ${shown.project.name} (${shown.project.id}). A reply in its threads wakes it, whoever wrote the thread.\n`
          : `${shown.name} owns no project now: only its own place project wakes it.\n`,
    );
    return 0;
  } catch (error) {
    return refused("inbox_no_answer", `Plannotator Inbox did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
}
