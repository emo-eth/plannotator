/**
 * `plannotator inbox projects move` (GRO-376): the agents' way to move one thread to another project, and back. What
 * can regress: a parser that takes a command the usage does not print (or the other way), a run that reads a refusal
 * as done, an undo the printed line does not run, and an older Inbox answering a bare 404 instead of `not_supported`.
 * Every process gets a temp HOME and data dir; only Inboxes these tests started are stopped.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mcpAnswerOf } from "@plannotator/shared/inbox/connection";
import { type InboxRegistryEntry, readInboxRegistry } from "@plannotator/shared/inbox/registry";
import { stubbedAgentClis } from "../../../tests/helpers/agent-cli-guard";
import { removeStubbedHtml, stubHookDistHtml } from "../../../tests/helpers/hook-dist-stub";
import { type InboxEntry, inboxEntryOf, stopInboxesUnder, stopInboxesUnderWhenGone, stopProvenInboxes } from "../../../tests/helpers/inbox-process";
import { NO_BROWSER } from "../../../tests/helpers/no-browser";
import { INBOX_PROJECTS_USAGE } from "./cli";
import { parseProjectsCommand, runInboxProjectsCommand } from "./inbox-projects-command";

const entry = resolve(import.meta.dir, "index.ts");
const roots: string[] = [];
let stubs: string[] = [];
const started: { entry: InboxEntry; root: string }[] = [];

beforeAll(() => {
  // The CLI imports the built HTML; these tests never read the pages.
  stubs = stubHookDistHtml();
});
afterAll(() => {
  removeStubbedHtml(stubs);
});
afterEach(async () => {
  await stopProvenInboxes(started.splice(0), { signal: "SIGKILL" });
  for (const root of roots.splice(0)) {
    // And any not yet tracked: one a projects command started after the test last read the registry.
    await stopInboxesUnder(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
// After the cleanup hooks: a stub's failure stops the hooks registered behind it.
const agents = stubbedAgentClis();

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

interface Box {
  root: string;
  dataDir: string;
  docs: string;
  site: string;
  env: Record<string, string>;
}

function sandbox(): Box {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-projects-move-cli-")));
  roots.push(root);
  stopInboxesUnderWhenGone(root);
  const dataDir = join(root, "home", ".plannotator");
  const docs = join(root, "code", "docs");
  const site = join(root, "code", "docs-site");
  for (const folder of [docs, site, dataDir]) mkdirSync(folder, { recursive: true });
  const env: Record<string, string> = {
    ...agents.env,
    HOME: join(root, "home"),
    TMPDIR: tmpdir(),
    PLANNOTATOR_RELAY_URL: "http://127.0.0.1:9",
    PLANNOTATOR_DATA_DIR: dataDir,
    PLANNOTATOR_BROWSER: NO_BROWSER,
    PLANNOTATOR_INBOX_CONNECT: "0",
    ...GIT_ENV,
  };
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ inboxBoard: true }));
  return { root, dataDir, docs, site, env };
}

async function projects(box: Box, args: string[]) {
  const proc = Bun.spawn([process.execPath, "run", entry, "inbox", "projects", ...args], { cwd: box.docs, env: box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const inbox = inboxEntryOf(box.dataDir);
  if (inbox && !started.some((s) => s.entry.pid === inbox.pid)) started.push({ entry: inbox, root: box.root });
  return { code, stdout, stderr };
}

const port = (box: Box) => readInboxRegistry(box.dataDir)!.port;
const api = async (box: Box, path: string) => (await fetch(`http://127.0.0.1:${port(box)}${path}`)).json() as Promise<any>;

async function tool(box: Box, name: string, args: Record<string, unknown>): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${port(box)}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const result = mcpAnswerOf(await response.text())?.result as { structuredContent?: unknown; isError?: boolean; content?: { text?: string }[] };
  expect(result.isError ? result.content?.[0]?.text : undefined).toBeUndefined();
  return result.structuredContent;
}

const say = (box: Box, folder: string, fields: Record<string, unknown>) => tool(box, "send_message", { project_path: folder, agent_name: "Claude Code", agent_host: "claude-code", agent_session: "ses_writer", ...fields });
const listedIn = async (box: Box, project: string): Promise<string[]> =>
  (await api(box, `/api/inbox/threads?project=${project}`)).sections.flatMap((section: { threads: { thread_id: string }[] }) => section.threads.map((row) => row.thread_id)).sort();

async function seeded() {
  const box = sandbox();
  expect((await projects(box, [])).stdout).toBe("No projects yet.\n");
  const docs = await say(box, box.docs, { subject: "Release notes", thread: "release", body: "The heron notes." });
  const site = await say(box, box.site, { subject: "Landing copy", thread: "landing", body: "The marlin copy." });
  return { box, docs: docs.project.id as string, site: site.project.id as string, docsThread: docs.thread_id as string };
}

/** An Inbox answering what `routes` gives and `not_found`, as every Inbox does, for the rest. */
async function against(routes: Record<string, () => Response | Promise<Response>>, argv: string[]) {
  const inbox = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => routes[new URL(req.url).pathname]?.() ?? Response.json({ error: "Not found", code: "not_found" }, { status: 404 }),
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    const code = await runInboxProjectsCommand(argv, { json: false, ensureRunning: async () => ({ port: inbox.port }) as InboxRegistryEntry, out: (text) => void stdout.push(text), err: (text) => void stderr.push(text) });
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    inbox.stop(true);
  }
}

describe("plannotator inbox projects move", () => {
  test("parses a move, and the usage prints it", () => {
    expect(parseProjectsCommand(["move", "msg_a", "--to", "prj_b"])).toEqual({ ok: true, op: "move", thread: "msg_a", to: "prj_b" });
    for (const argv of [["move"], ["move", "msg_a"], ["move", "--to", "prj_b"], ["move", "msg_a", "--to"], ["move", "msg_a", "msg_b", "--to", "prj_b"], ["move", "msg_a", "--to", "prj_b", "--force"], ["move", "msg_a", "--to", "prj_b", "--to", "prj_c"]]) {
      expect(parseProjectsCommand(argv).ok).toBe(false);
    }
    expect(INBOX_PROJECTS_USAGE).toContain("plannotator inbox projects move <thread id> --to <project id>");
  });

  test("moves a thread to another project, says how to undo, and the undo comes back", async () => {
    const { box, docs, site, docsThread } = await seeded();
    const run = await projects(box, ["move", docsThread, "--to", site]);
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("Moved the thread to docs-site. To undo: ");
    expect(run.stdout).toContain(`inbox projects move ${docsThread} --to ${docs}`);
    expect(await listedIn(box, site)).toContain(docsThread);
    expect(await listedIn(box, docs)).not.toContain(docsThread);

    const again = await projects(box, ["move", docsThread, "--to", site]);
    expect(again.code).toBe(0);
    expect(again.stdout).toBe("The thread is already in docs-site. Nothing changed.\n");
    const asJson = await projects(box, ["move", docsThread, "--to", site, "--json"]);
    expect(asJson.code).toBe(0);
    expect(JSON.parse(asJson.stdout)).toEqual({ thread_id: docsThread, from: site, to: site, moved: false });

    const undone = await projects(box, ["move", docsThread, "--to", docs]);
    expect(undone.code).toBe(0);
    expect(undone.stdout).toContain("Moved the thread to docs. To undo: ");
    expect(await listedIn(box, docs)).toContain(docsThread);
    expect(await listedIn(box, site)).not.toContain(docsThread);
  }, 30_000);

  test("a refusal never reads as done, and an Inbox older than the route says so", async () => {
    const { box, docs, site, docsThread } = await seeded();
    const missing = "msg_01M8MZMFB6QGC79A3JXQPM1BAD";
    const unknown = await projects(box, ["move", missing, "--to", site]);
    expect([unknown.code, unknown.stdout]).toEqual([1, ""]);
    expect(unknown.stderr).toStartWith("thread_not_found:");
    const nobody = "prj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const noProject = await projects(box, ["move", docsThread, "--to", nobody]);
    expect(noProject.code).toBe(1);
    expect(noProject.stderr).toStartWith("project_not_found:");
    // A name for an id, the likely slip, points at the ids.
    expect((await projects(box, ["move", "release", "--to", site])).stderr).toStartWith("validation_error:");
    expect((await projects(box, ["move", docsThread, "--to", "docs-site"])).stderr).toStartWith("validation_error:");
    expect(await listedIn(box, docs)).toContain(docsThread);

    const older = await against({ "/api/inbox/projects": () => Response.json({ serverSession: "s", projects: [{ id: docs, name: "docs", root: "/a", threads: 1 }] }) }, ["move", docsThread, "--to", site]);
    expect(older.code).toBe(1);
    expect(older.stderr).toStartWith("not_supported:");
  }, 30_000);
});
