/**
 * `plannotator inbox cloud-agents …` (GRO-324): a deploy step maps a project to the bot that answers in it by names
 * (`set saddler saddle`), and lists the mapping. What regresses: a name resolved to the wrong agent or project, an
 * ambiguous name taken anyway, a refusal read as success, or the request's shape.
 */
import { describe, expect, test } from "bun:test";
import type { InboxCloudAgentView } from "@plannotator/core/inbox-cloud";
import type { InboxRouteFetch } from "./inbox-route-fetch";
import { parseCloudAgentsCommand, runInboxCloudAgentsCommand } from "./inbox-cloud-agents-command";

const agent = (session: string, name: string, project: { id: string; name: string } | null = null): InboxCloudAgentView =>
  ({ session, name, preset: "other", project, created_at: "2026-12-01T00:00:00.000Z", wake: true, key_rejected_at: null, link: { state: "connected", last_seen_at: null } }) as InboxCloudAgentView;

const AGENTS = [agent("cloud.00000000c0de", "creatordex", { id: "prj_creatordex", name: "creatordex" }), agent("cloud.000000005add", "saddler")];
const PROJECTS = [
  { id: "prj_creatordex", name: "creatordex" },
  { id: "prj_saddle", name: "saddle" },
  { id: "prj_night", name: "nightwatch-desk" },
];

function inbox(overrides: { setProject?: (session: string, projectId: string | null) => { status: number; body: Record<string, unknown> } } = {}) {
  const calls: { path: string; method?: string; body?: Record<string, unknown> }[] = [];
  const route: InboxRouteFetch = async (path, init) => {
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ path, ...(init?.method ? { method: init.method } : {}), ...(body ? { body } : {}) });
    if (init?.method !== "POST") return Response.json({ agents: AGENTS, projects: PROJECTS });
    const match = /^\/api\/inbox\/cloud-agents\/([^/]+)\/project$/.exec(path);
    if (!match) return Response.json({ error: "Not found", code: "not_found" }, { status: 404 });
    const session = decodeURIComponent(match[1]!);
    const projectId = (body?.project_id ?? null) as string | null;
    const answer = overrides.setProject?.(session, projectId) ?? {
      status: 200,
      body: { agent: agent(session, AGENTS.find((a) => a.session === session)!.name, projectId ? { id: projectId, name: PROJECTS.find((p) => p.id === projectId)?.name ?? projectId } : null), agents: AGENTS, projects: PROJECTS },
    };
    return Response.json(answer.body, { status: answer.status });
  };
  const run = (argv: string[], json = false) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const result = runInboxCloudAgentsCommand(argv, {
      json,
      ensureRunning: () => Promise.reject(new Error("the fake route is used")),
      fetchRoute: route,
      self: "plannotator",
      out: (text) => void stdout.push(text),
      err: (text) => void stderr.push(text),
    });
    return result.then((code) => ({ code, stdout: stdout.join(""), stderr: stderr.join("") }));
  };
  return { calls, run };
}

describe("parsing", () => {
  test("list, set and clear", () => {
    expect(parseCloudAgentsCommand([])).toEqual({ ok: true, op: "list" });
    expect(parseCloudAgentsCommand(["set", "saddler", "saddle"])).toEqual({ ok: true, op: "set", agent: "saddler", project: "saddle" });
    expect(parseCloudAgentsCommand(["clear", "saddler"])).toEqual({ ok: true, op: "clear", agent: "saddler" });
    expect(parseCloudAgentsCommand(["set", "saddler"]).ok).toBe(false);
    expect(parseCloudAgentsCommand(["clear"]).ok).toBe(false);
    expect(parseCloudAgentsCommand(["frobnicate"]).ok).toBe(false);
  });
});

describe("plannotator inbox cloud-agents", () => {
  test("lists each agent and the project it owns", async () => {
    const w = inbox();
    const { code, stdout } = await w.run([]);
    expect(code).toBe(0);
    expect(stdout).toContain("creatordex  cloud.00000000c0de  owns creatordex  prj_creatordex");
    expect(stdout).toContain("saddler  cloud.000000005add  owns no project");
    expect(w.calls.map((call) => call.path)).toEqual(["/api/inbox/cloud-agents"]);
  });

  test("set maps an agent and a project by name and posts the project's id", async () => {
    const w = inbox();
    const { code, stdout } = await w.run(["set", "saddler", "Saddle"]);
    expect(code).toBe(0);
    expect(w.calls.at(-1)).toMatchObject({ path: "/api/inbox/cloud-agents/cloud.000000005add/project", method: "POST", body: { project_id: "prj_saddle" } });
    expect(stdout).toContain("saddler owns saddle (prj_saddle)");
  });

  test("a project id works too, and clear posts null", async () => {
    const w = inbox();
    expect((await w.run(["set", "cloud.000000005add", "prj_night"])).code).toBe(0);
    expect(w.calls.at(-1)!.body).toEqual({ project_id: "prj_night" });
    const cleared = await w.run(["clear", "saddler"]);
    expect(cleared.code).toBe(0);
    expect(w.calls.at(-1)!.body).toEqual({ project_id: null });
    expect(cleared.stdout).toContain("owns no project now");
  });

  test("a name that matches two agents is refused, and nothing is changed", async () => {
    const w = inbox();
    // Two agents with one name, as a person can pair.
    const twin = agent("cloud.00000000aaaa", "saddler");
    const route: InboxRouteFetch = async (path, init) =>
      path === "/api/inbox/cloud-agents" && !init ? Response.json({ agents: [...AGENTS, twin], projects: PROJECTS }) : Response.json({ error: "Not found" }, { status: 404 });
    const stderr: string[] = [];
    const code = await runInboxCloudAgentsCommand(["set", "saddler", "saddle"], { json: false, ensureRunning: () => Promise.reject(new Error("no")), fetchRoute: route, err: (text) => void stderr.push(text) });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("validation_error: saddler names 2 cloud agents");
  });

  test("an unknown agent or project says so", async () => {
    const w = inbox();
    const missingAgent = await w.run(["set", "nobody", "saddle"]);
    expect([missingAgent.code, missingAgent.stderr]).toMatchObject([1, expect.stringContaining("cloud_agent_not_found")]);
    const missingProject = await w.run(["set", "saddler", "nowhere"]);
    expect([missingProject.code, missingProject.stderr]).toMatchObject([1, expect.stringContaining("project_not_found")]);
  });

  test("the Inbox's refusal is printed as its code", async () => {
    const w = inbox({ setProject: () => ({ status: 409, body: { error: "creatordex is creatordex's project already: a project has one cloud agent.", code: "project_owned", field: "project_id" } }) });
    const { code, stderr } = await w.run(["set", "saddler", "creatordex"]);
    expect(code).toBe(1);
    expect(stderr).toContain("project_owned: creatordex is creatordex's project already");
  });

  test("--json answers the route's body", async () => {
    const w = inbox();
    const { code, stdout } = await w.run(["set", "saddler", "saddle"], true);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).agent).toMatchObject({ name: "saddler", project: { id: "prj_saddle", name: "saddle" } });
  });
});
