/**
 * A person's reply wakes the cloud agent that owns the thread's project, whoever wrote the thread and whoever the
 * reply names (GRO-324): a studio agent's thread, the owner's own, another cloud bot's — the project's owner is the
 * one woken, once. Ownership is only the agent's `project_id`: pairing sets it to the agent's own place project, and
 * once cleared the agent owns nothing, not even that place; a project has one owner, refused with `project_owned`
 * (409) for another.
 * Setting an owner wakes it for what the person writes from then on, never for the project's older replies. A reply
 * in a project nobody owns wakes nobody, explained once. The cloud wake over a real store in a temp data dir, with a
 * fake webhook (no network), and the routes on a real listener.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxAuthor, InboxProject } from "@plannotator/core/inbox-types";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { startInboxServer } from "./inbox";
import { CloudAgentError, createInboxCloudAgents, readCloudAgents, type InboxCloudAgent } from "./inbox-cloud-agents";
import { createInboxCloudWake } from "./inbox-cloud-wake";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const STUDIO: InboxAuthor = { kind: "agent", host: "omp", session: "ses_studio", name: "studio" };

/** A store in a temp data dir, cloud agents paired on it, and (on `start`) the wake. `now`: the clock all three read. */
function world(now: () => Date = () => new Date()) {
  const root = mkdtempSync(join(tmpdir(), "plannotator-cloud-wake-owner-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const store = InboxStore.open(dataDir, { now });
  const logs: string[] = [];
  const agents = createInboxCloudAgents({ store, dataDir, now });
  const project = (name: string): InboxProject => store.ensureProject({ name, root: join(root, name) });
  const pair = async (name: string): Promise<InboxCloudAgent> => {
    const paired = await agents.pair({ name, preset: "other", url: `https://hooks.example.invalid/${name}`, key: "test-key" });
    return paired.agent;
  };
  const authored = (agent: InboxCloudAgent): InboxAuthor => ({ kind: "agent", host: "cloud", session: agent.session, name: agent.name });
  /** A thread root in `projectId` and the person's reply to it (addressed to its author, as the default is). */
  const thread = (author: InboxAuthor, projectId: string) => {
    const asked = store.sendMessage({ project_id: projectId, author, subject: "Status", body: "Shipped it." }).message;
    const reply = store.sendReply(asked.id, { idempotency_key: `k-${asked.id}`, words: "Thanks." }).reply;
    return { asked, reply };
  };
  const woken: string[] = [];
  const start = () => {
    const fakeFetch = (async (url: string) => {
      woken.push(new URL(url).pathname.slice(1));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const wake = createInboxCloudWake({ store, agents, pin: () => {}, threadUrl: (id) => `http://127.0.0.1:1/#thread=${id}`, fetch: fakeFetch, gapMs: 0, now: () => now().getTime(), log: (line) => logs.push(line) });
    cleanup.push(() => wake.stop());
    return wake;
  };
  return { store, agents, dataDir, logs, project, pair, authored, thread, woken, start };
}

test("a studio agent's thread in creatordex wakes creatordex once, whoever posted it", async () => {
  const w = world();
  const creatordex = await w.pair("creatordex");
  const creatordexProject = w.project("creatordex");
  w.agents.setProject(creatordex.session, creatordexProject.id);
  const { reply } = w.thread(STUDIO, creatordexProject.id);
  const wake = w.start();
  await wake.sweep();
  await wake.sweep();
  expect(w.woken).toEqual(["creatordex"]);
  expect(w.store.message(reply.id)!.cloud_wake).toMatchObject({ state: "started", name: "creatordex" });
});

test("a thread creatordex itself posted in its project wakes creatordex once", async () => {
  const w = world();
  const creatordex = await w.pair("creatordex");
  w.agents.setProject(creatordex.session, w.project("creatordex").id);
  const { reply } = w.thread(w.authored(creatordex), w.project("creatordex").id);
  const wake = w.start();
  await wake.sweep();
  await wake.sweep();
  expect(w.woken).toEqual(["creatordex"]);
  expect(w.store.message(reply.id)!.cloud_wake).toMatchObject({ state: "started", name: "creatordex" });
});

test("another cloud bot's thread in creatordex wakes creatordex once and saddler never", async () => {
  const w = world();
  const creatordex = await w.pair("creatordex");
  const saddler = await w.pair("saddler");
  w.agents.setProject(creatordex.session, w.project("creatordex").id);
  w.agents.setProject(saddler.session, w.project("saddle").id);
  const { reply } = w.thread(w.authored(saddler), w.project("creatordex").id);
  const wake = w.start();
  await wake.sweep();
  await wake.sweep();
  expect(w.woken).toEqual(["creatordex"]);
  expect(w.store.message(reply.id)!.cloud_wake).toMatchObject({ state: "started", name: "creatordex" });
});

test("a reply in a project nobody owns wakes nobody, and says so once across sweeps", async () => {
  const w = world();
  const saddler = await w.pair("saddler");
  w.agents.setProject(saddler.session, w.project("saddle").id);
  const { reply } = w.thread(w.authored(saddler), w.project("chezmoi").id);
  const wake = w.start();
  await wake.sweep();
  await wake.sweep();
  await wake.sweep();
  expect(w.woken).toEqual([]);
  expect(w.store.message(reply.id)!.cloud_wake ?? null).toBeNull();
  const said = w.logs.filter((line) => line.includes("no cloud agent owns project chezmoi"));
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("Status");
});

test("pairing sets the agent's own place as its project; cleared, a reply there wakes nobody", async () => {
  const w = world();
  const nightwatch = await w.pair("nightwatch");
  const place = w.agents.home(nightwatch);
  expect(nightwatch.project_id).toBe(place.id);
  const first = w.thread(w.authored(nightwatch), place.id).reply;
  const wake = w.start();
  await wake.sweep();
  expect(w.woken).toEqual(["nightwatch"]);
  expect(w.store.message(first.id)!.cloud_wake).toMatchObject({ state: "started", name: "nightwatch" });

  w.agents.setProject(nightwatch.session, null);
  const second = w.thread(w.authored(w.agents.agent(nightwatch.session)!), place.id).reply;
  await wake.sweep();
  await wake.sweep();
  expect(w.woken).toEqual(["nightwatch"]);
  expect(w.store.message(second.id)!.cloud_wake ?? null).toBeNull();
  expect(w.logs.filter((line) => line.includes(`no cloud agent owns project ${place.name}`))).toHaveLength(1);
});

test("setting an owner wakes it for replies from then on, never for the project's older ones", async () => {
  let clock = Date.parse("2026-12-04T10:00:00.000Z");
  const w = world(() => new Date(clock));
  const creatordex = await w.pair("creatordex");
  const project = w.project("creatordex");
  const before = w.thread(STUDIO, project.id).reply;
  clock += 60_000;
  w.agents.setProject(creatordex.session, project.id);
  clock += 60_000;
  const after = w.thread(STUDIO, project.id).reply;
  const wake = w.start();
  await wake.sweep();
  await wake.sweep();
  expect(w.woken).toEqual(["creatordex"]);
  expect(w.store.message(after.id)!.cloud_wake).toMatchObject({ state: "started", name: "creatordex" });
  expect(w.store.message(before.id)!.cloud_wake ?? null).toBeNull();
  // Setting the same project again keeps the time it was first set: the older reply stays unwoken.
  clock += 60_000;
  w.agents.setProject(creatordex.session, project.id);
  await wake.sweep();
  expect(w.woken).toEqual(["creatordex"]);
});

test("a project has one owner: another agent's set is refused with project_owned, null clears it, and the file keeps it", async () => {
  const w = world();
  const creatordex = await w.pair("creatordex");
  const saddler = await w.pair("saddler");
  const creatordexProject = w.project("creatordex");
  w.agents.setProject(creatordex.session, creatordexProject.id);

  let refused: unknown = null;
  try {
    w.agents.setProject(saddler.session, creatordexProject.id);
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(CloudAgentError);
  expect((refused as CloudAgentError).code).toBe("project_owned");
  expect((refused as CloudAgentError).message).toContain("creatordex");
  expect(readCloudAgents(w.dataDir).find((agent) => agent.session === saddler.session)!.project_id).toBe(saddler.project_id);

  const saddle = w.project("saddle");
  w.agents.setProject(saddler.session, saddle.id);
  expect(readCloudAgents(w.dataDir).find((agent) => agent.session === saddler.session)!.project_id).toBe(saddle.id);
  w.agents.setProject(saddler.session, null);
  expect(readCloudAgents(w.dataDir).find((agent) => agent.session === saddler.session)!.project_id).toBeNull();
});

test("the route answers 409 project_owned for a project another cloud agent owns, and null clears it", async () => {
  const root = mkdtempSync(join(tmpdir(), "plannotator-cloud-wake-owner-route-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const server = await startInboxServer({ dataDir });
  cleanup.push(() => server.stop());
  const project = server.store.ensureProject({ name: "creatordex", root: join(root, "creatordex") });
  const call = async (path: string, body?: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify({ serverSession: server.serverSession, ...body }) } : {}),
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };
  const paired = async (name: string) => (await call("/api/inbox/cloud-agents", { name, preset: "other" })).json.agent as { session: string };
  const creatordex = await paired("creatordex");
  const saddler = await paired("saddler");

  const set = await call(`/api/inbox/cloud-agents/${creatordex.session}/project`, { project_id: project.id });
  expect(set.status).toBe(200);
  expect(set.json.agent).toMatchObject({ project: { id: project.id } });

  const clash = await call(`/api/inbox/cloud-agents/${saddler.session}/project`, { project_id: project.id });
  expect(clash.status).toBe(409);
  expect(clash.json.code).toBe("project_owned");
  expect(String(clash.json.error)).toContain("creatordex");
  expect(readCloudAgents(dataDir).find((agent) => agent.session === saddler.session)!.project_id).not.toBe(project.id);

  const cleared = await call(`/api/inbox/cloud-agents/${creatordex.session}/project`, { project_id: null });
  expect(cleared.status).toBe(200);
  expect(cleared.json.agent).toMatchObject({ project: null });
  expect(readCloudAgents(dataDir).find((agent) => agent.session === creatordex.session)!.project_id).toBeNull();
});
