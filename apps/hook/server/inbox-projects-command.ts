/**
 * `plannotator inbox projects …` (approval "project-combine"): a person asks an
 * agent to clean up their Inbox projects, and the agent lists them, combines
 * one into another, moves one thread to another project, and undoes a combine
 * later. A command and not a tool: every tool's text costs every agent tokens
 * in every session, and this runs seldom.
 *
 * A thin client over the routes the window uses on this computer's listener
 * (`GET /api/inbox/projects`, `GET /api/inbox/tidy`, `POST
 * /api/inbox/projects/:id/combine`, `POST /api/inbox/threads/:id/project`),
 * starting a stopped Inbox detached as `plannotator card` does. The rules live
 * once, in the store. A combine remembers nothing here, so an undo works from
 * any session, at any time; a move answers its `from`, so its undo is a move
 * back.
 *
 * stdout: a text answer, or JSON with --json. A refusal goes to stderr as
 * `<code>: <message>` and exits 1; bad usage exits 2.
 */

import { type InboxTidyCombine, isInboxId } from "@plannotator/core/inbox-types";
import { inboxEnsureFailedWords, type InboxRegistryEntry } from "@plannotator/shared/inbox/registry";
import { hasHelpFlag, INBOX_PROJECTS_USAGE } from "./cli";
import { localRouteFetch, type InboxRouteFetch } from "./inbox-route-fetch";
import { writeWholeToStdout } from "./write-whole-stdout";
import { resolve } from "node:path";

/** One request never waits longer: a wedged Inbox must not hang the agent. */
const REQUEST_TIMEOUT_MS = 90_000;
/** How long a list waits for the Inbox to read its repositories, which takes moments after a start. */
const TIDY_WAIT_MS = 5_000;
const TIDY_POLL_MS = 100;

export type ParsedProjectsCommand =
  | { ok: true; op: "list" }
  | { ok: true; op: "combine"; project: string; into: string }
  | { ok: true; op: "move"; thread: string; to: string }
  | { ok: true; op: "undo"; project: string }
  | { ok: true; op: "add"; path: string }
  | { ok: false; error: string };

export function parseProjectsCommand(argv: readonly string[]): ParsedProjectsCommand {
  const [op, ...rest] = argv;
  if (op === undefined) return { ok: true, op: "list" };
  if (op === "add") {
    const [path, ...more] = rest;
    if (path === undefined || path.startsWith("--") || more.length > 0) return { ok: false, error: "inbox projects add takes one folder." };
    return { ok: true, op, path: resolve(path) };
  }
  if (op === "undo") {
    const [project, ...more] = rest;
    if (project === undefined || project.startsWith("--") || more.length > 0) return { ok: false, error: "inbox projects undo takes one project id." };
    return { ok: true, op, project };
  }
  if (op !== "combine" && op !== "move") return { ok: false, error: `Unknown inbox projects command: ${op}` };
  const positional: string[] = [];
  const flag = op === "combine" ? "--into" : "--to";
  let target: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === flag) {
      if (target !== null) return { ok: false, error: `${flag} given twice.` };
      target = rest[++i] ?? null;
      if (target === null) return { ok: false, error: `${flag} takes a project id.` };
    } else if (arg.startsWith("--")) return { ok: false, error: `Unknown inbox projects option: ${arg}` };
    else positional.push(arg);
  }
  if (positional.length !== 1 || target === null) {
    return { ok: false, error: op === "combine" ? "inbox projects combine needs: <project id> --into <project id>." : "inbox projects move needs: <thread id> --to <project id>." };
  }
  return op === "combine" ? { ok: true, op, project: positional[0]!, into: target } : { ok: true, op, thread: positional[0]!, to: target };
}

interface Member {
  id: string;
  name: string;
  root: string;
}

interface Folder extends Member {
  threads: number;
  combined?: Member[];
}

interface Answer {
  status: number;
  body: Record<string, unknown> | null;
}

export interface ProjectsCommandDeps {
  json: boolean;
  ensureRunning: () => Promise<InboxRegistryEntry>;
  /** This program as a shell line, for the commands the answers print. Default `plannotator`. */
  self?: string;
  out?: (text: string) => void | Promise<void>;
  err?: (text: string) => void;
  /** Tests: how long one request, and a list's wait for the repositories, may take. */
  timeoutMs?: number;
  tidyWaitMs?: number;
  /** A paired cloud agent's way to the person's Inbox (inbox-call-command.ts `inboxPairedRouteFetch`), in place of this computer's. */
  fetchRoute?: InboxRouteFetch;
}

const threadCount = (count: number) => `${count} ${count === 1 ? "thread" : "threads"}`;

function listText(folders: readonly Folder[], suggestions: readonly InboxTidyCombine[], loading: boolean, self: string): string {
  if (folders.length === 0) return "No projects yet.\n";
  const lines: string[] = [];
  for (const folder of folders) {
    lines.push(`${folder.name}  ${folder.id}`, `  ${folder.root}`, `  ${threadCount(folder.threads)}`);
    if (folder.combined) {
      lines.push("  Combined into it:");
      for (const member of folder.combined) lines.push(`    ${member.name}  ${member.id}  ${member.root}`);
    }
    lines.push("");
  }
  if (suggestions.length > 0) {
    lines.push("Suggested combines:");
    for (const { from, into, why } of suggestions) lines.push(`  ${from.name} into ${into.name}: ${why}`, `    ${self} inbox projects combine ${from.id} --into ${into.id}`);
    lines.push("");
  }
  if (loading) lines.push("Suggestions are still loading: the Inbox has not read every repository. List again in a moment.");
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Run `plannotator inbox projects …`; resolves to the exit code. */
export async function runInboxProjectsCommand(argv: readonly string[], deps: ProjectsCommandDeps): Promise<number> {
  const out = deps.out ?? writeWholeToStdout;
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  const self = deps.self ?? "plannotator";
  if (hasHelpFlag([...argv])) {
    await out(`${INBOX_PROJECTS_USAGE}\n`);
    return 0;
  }
  const parsed = parseProjectsCommand(argv);
  if (!parsed.ok) {
    err(`${parsed.error}\n${INBOX_PROJECTS_USAGE}\n`);
    return 2;
  }
  // A name is the likely slip: the list prints both, and only an id is one project for sure.
  const notAnId = (parsed.op === "combine" ? [parsed.project, parsed.into] : parsed.op === "undo" ? [parsed.project] : parsed.op === "move" ? [parsed.to] : []).find((id) => !isInboxId("prj", id));
  if (notAnId !== undefined) {
    err(`validation_error: ${notAnId} is not a project id. Run '${self} inbox projects' for the ids (prj_…).\n`);
    return 1;
  }
  if (parsed.op === "move" && !isInboxId("msg", parsed.thread)) {
    err(`validation_error: ${parsed.thread} is not a thread id (msg_…).\n`);
    return 1;
  }
  const print = (json: unknown, text: string) => out(deps.json ? `${JSON.stringify(json, null, 2)}\n` : text);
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
  /** Tidy's plan once the repositories are read, or the last one with `loading` when they take too long. A list read never runs git itself. */
  const suggestionsOf = async () => {
    const deadline = Date.now() + (deps.tidyWaitMs ?? TIDY_WAIT_MS);
    for (;;) {
      const { body } = await request("/api/inbox/tidy?surface=list");
      const loading = body?.combine_loading === true;
      if (!loading || Date.now() >= deadline) return { suggestions: (body?.combine as InboxTidyCombine[] | undefined) ?? [], loading };
      await Bun.sleep(TIDY_POLL_MS);
    }
  };
  try {
    if (parsed.op === "add") {
      const answer = await request("/api/inbox/projects", { path: parsed.path });
      const added = answer.body as { project?: Member; created?: boolean } | null;
      if (answer.status !== 200 || !added?.project) {
        const code = answer.body?.code;
        if (typeof code !== "string" || code === "not_found") return refused("not_supported", "This Plannotator Inbox is older than this command and cannot add a project. Tell the person to update it.");
        return refused(code, String(answer.body?.error ?? "No project was added."));
      }
      const { name, id, root } = added.project;
      await print(added, added.created ? `Added project ${name}  ${id}\n  ${root}\n` : `${parsed.path} is already in project ${name}  ${id}\n  ${root}\n`);
      return 0;
    }
    const listed = await request("/api/inbox/projects");
    const folders = listed.body?.projects as Folder[] | undefined;
    if (listed.status !== 200 || !folders) {
      err("Plannotator Inbox did not list its projects.\n");
      return 1;
    }
    if (parsed.op === "list") {
      const { suggestions, loading } = await suggestionsOf();
      const projects = folders.map(({ id, name, root, threads, combined }) => ({ id, name, root, threads, ...(combined ? { combined } : {}) }));
      await print({ projects, suggestions, ...(loading ? { suggestions_loading: true } : {}) }, listText(folders, suggestions, loading, self));
      return 0;
    }

    if (parsed.op === "move") {
      const shown = folders.find((folder) => folder.id === parsed.to) ?? folders.find((folder) => folder.combined?.some((member) => member.id === parsed.to));
      const target = shown?.id === parsed.to ? shown.name : (shown?.combined?.find((member) => member.id === parsed.to)?.name ?? parsed.to);
      const answer = await request(`/api/inbox/threads/${encodeURIComponent(parsed.thread)}/project`, { project_id: parsed.to });
      const moved = answer.body as { thread_id?: unknown; from?: unknown; to?: unknown; moved?: unknown } | null;
      if (answer.status !== 200 || !moved || typeof moved.thread_id !== "string" || typeof moved.from !== "string" || typeof moved.to !== "string" || typeof moved.moved !== "boolean") {
        // The id was well formed, so `not_found` (not `project_not_found`) means no such route: an Inbox from before moving.
        const code = answer.body?.code;
        if (typeof code !== "string" || code === "not_found") return refused("not_supported", "This Plannotator Inbox is older than this command and cannot move a thread. Tell the person to update it.");
        return refused(code, String(answer.body?.error ?? "The thread did not move."));
      }
      if (!moved.moved) {
        await print(moved, `The thread is already in ${target}. Nothing changed.\n`);
        return 0;
      }
      await print(moved, `Moved the thread to ${target}. To undo: ${self} inbox projects move ${moved.thread_id} --to ${moved.from}\n`);
      return 0;
    }

    const { project } = parsed;
    /** The project that shows `id`: itself, or the one it is combined into. */
    const headOf = (id: string) => folders.find((folder) => folder.id === id || folder.combined?.some((member) => member.id === id));
    const head = headOf(project);
    const name = head?.id === project ? head.name : (head?.combined?.find((member) => member.id === project)?.name ?? project);
    const into = parsed.op === "combine" ? parsed.into : null;
    if (into !== null && into !== project && head && head.id !== project && head.id === headOf(into)?.id) {
      await print({ project: head, changed: false }, `${name} is already in ${head.name}. Nothing changed.\n`);
      return 0;
    }

    // Asked of the route even when the list shows a project of its own: an older Inbox lists a combined project that way.
    const answer = await request(`/api/inbox/projects/${encodeURIComponent(project)}/combine`, { into });
    const shown = answer.body?.project as Folder | null | undefined;
    if (answer.status !== 200 || !shown) {
      // The id was well formed, so `not_found` (not `project_not_found`) means no such route: an Inbox from before combining.
      const code = answer.body?.code;
      if (typeof code !== "string" || code === "not_found") return refused("not_supported", "This Plannotator Inbox is older than this command and cannot combine projects. Tell the person to update it.");
      return refused(code, String(answer.body?.error ?? "The projects did not change."));
    }
    if (into !== null) {
      await print({ project: shown, changed: true }, `Combined ${name} into ${shown.name}. To undo: ${self} inbox projects undo ${project}\n`);
      return 0;
    }
    // The route answers 200 and writes nothing for a project that is not combined, which must not read as done.
    if (head?.id === project) {
      const members = head.combined?.map((member) => `${member.name} (${member.id})`).join(", ");
      return refused("not_combined", `${name} is not combined into another project.${members ? ` In it: ${members}. Undo one of those.` : ""}`);
    }
    const kept = shown.combined?.map((member) => member.name).join(", ");
    await print({ project: shown, changed: true }, `${shown.name} is its own project again${kept ? `, with ${kept} still combined into it` : ""}.\n`);
    return 0;
  } catch (error) {
    err(`Plannotator Inbox did not answer: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
