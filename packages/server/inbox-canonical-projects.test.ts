/**
 * GRO-512: with canonical projects on, an agent's send from a linked worktree, a subfolder or a symlink lands in
 * the registered project, and a send from an unknown folder is refused with the registered list and makes nothing.
 * The person still adds a project on purpose (`POST /api/inbox/projects`). A real Inbox on loopback, real git.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { InboxProject } from "@plannotator/core/inbox-types";
import { startInboxServer, type InboxServer } from "./inbox";
import { canonicalProjectOf, projectNotRegistered } from "./inbox-canonical-projects";

const scratch: string[] = [];
const servers: InboxServer[] = [];
const clients: Client[] = [];
const ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const server of servers.splice(0)) server.stop();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", "-c", "init.defaultBranch=main", ...args], { cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
}

/** `api` (a repository with `src/deep`), its linked worktree `wt/api-feature`, a symlink `link` to it, and `stray`. */
function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-canonical-")));
  scratch.push(root);
  const main = join(root, "api");
  mkdirSync(join(main, "src", "deep"), { recursive: true });
  git(root, "init", "-q", main);
  writeFileSync(join(main, "src", "deep", "a.txt"), "a\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "init");
  const worktree = join(root, "wt", "api-feature");
  mkdirSync(join(root, "wt"));
  git(main, "worktree", "add", "-q", worktree, "-b", "feature");
  const link = join(root, "link");
  symlinkSync(main, link);
  const stray = join(root, "stray");
  mkdirSync(stray);
  return { root, main, worktree, link, stray, dataDir: join(root, "data") };
}

async function start(dataDir: string, canonicalProjectsOnly: boolean): Promise<InboxServer> {
  const server = await startInboxServer({ dataDir, phones: false, canonicalProjectsOnly });
  servers.push(server);
  return server;
}

async function agent(server: InboxServer): Promise<Client> {
  const client = new Client({ name: "inbox-canonical-projects-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
  clients.push(client);
  return client;
}

async function send(client: Client, args: Record<string, unknown>) {
  return (await client.callTool({ name: "send_message", arguments: args })) as { isError?: boolean; content: { text: string }[]; structuredContent: { project: { id: string } } };
}

async function addProject(server: InboxServer, path: string) {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/inbox/projects`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) });
  return { status: response.status, body: (await response.json()) as { created: boolean; project: { id: string; root: string } } };
}

test("canonical on: worktree, subfolder and symlink sends land in the registered project; an unknown folder is refused and makes nothing", async () => {
  const { main, worktree, link, stray, dataDir } = world();
  const server = await start(dataDir, true);
  const client = await agent(server);

  // Fresh Inbox, nothing registered: refused, with no project made.
  const first = await send(client, { project_path: main, body: "Hello.", agent_session: "ses_a" });
  expect(first.isError).toBe(true);
  expect(first.content[0]!.text).toContain("project_not_registered");
  expect(server.store.allProjects()).toHaveLength(0);

  // The person adds it on purpose; a second add is a no-op.
  const added = await addProject(server, main);
  expect(added.status).toBe(200);
  expect(added.body.created).toBe(true);
  expect(added.body.project.root).toBe(main);
  expect((await addProject(server, join(main, "src"))).body.created).toBe(false);

  for (const path of [main, worktree, join(worktree, "src", "deep"), join(main, "src", "deep"), link, join(link, "src")]) {
    const sent = await send(client, { project_path: path, body: `From ${path}.`, agent_session: "ses_a" });
    expect(sent.isError).toBeUndefined();
    expect(sent.structuredContent.project.id).toBe(added.body.project.id);
  }

  const refused = await send(client, { project_path: stray, body: "Lost.", agent_session: "ses_b" });
  expect(refused.isError).toBe(true);
  const text = refused.content[0]!.text;
  expect(text).toContain("project_not_registered");
  expect(text).toContain(`api (${main})`);
  expect(text).toContain("plannotator inbox projects add");
  expect(server.store.allProjects().map((p) => p.root)).toEqual([main]);
});

test("canonical off (the default): an unknown folder still makes its project, as upstream", async () => {
  const { stray, dataDir } = world();
  const server = await start(dataDir, false);
  const client = await agent(server);
  const sent = await send(client, { project_path: stray, body: "Hi.", agent_session: "ses_a" });
  expect(sent.isError).toBeUndefined();
  expect(server.store.allProjects().map((p) => p.root)).toEqual([stray]);
});

const project = (name: string, root: string, extra: { hidden?: true } = {}): InboxProject => ({ id: `prj_${name}`, key: name, name, root, created_at: "2026-01-01T00:00:00Z", ...extra });

test("canonicalProjectOf: exact root, an older worktree project, the nearest holder; never the home folder or a hidden project", () => {
  const projects = [project("home", "/h"), project("api", "/h/api"), project("deep", "/h/api/pkg"), project("old-wt", "/h/wt/api-x"), project("super", "/h/super", { hidden: true })];
  const store = { projectByRoot: (root: string) => projects.find((p) => p.root === root) ?? null, allProjects: () => projects, listProjects: () => projects.filter((p) => !p.hidden) };
  const of = (root: string, folder: string, worktree?: string) => canonicalProjectOf(store, { root, folder, ...(worktree ? { worktree } : {}) }, "/h")?.name ?? null;
  expect(of("/h/api", "/h/api/src")).toBe("api");
  expect(of("/h/api", "/h/wt/api-x/src", "/h/wt/api-x")).toBe("api");
  expect(of("/h/other", "/h/wt/api-x/src", "/h/wt/api-x")).toBe("old-wt");
  expect(of("/h/api/pkg/x", "/h/api/pkg/x")).toBe("deep");
  expect(of("/h/stray", "/h/stray")).toBeNull();
  expect(of("/h/super/a", "/h/super/a")).toBeNull();
});

test("projectNotRegistered names every project in its details and caps its text", () => {
  const many = Array.from({ length: 45 }, (_, i) => project(`p${i}`, `/w/p${i}`));
  const error = projectNotRegistered("/x", "/x", many);
  expect(error.code).toBe("project_not_registered");
  expect((error.details.projects as unknown[]).length).toBe(45);
  expect(error.message).toContain("and 5 more");
  expect(projectNotRegistered("/x", "/x", []).message).toContain("no registered projects yet");
});
