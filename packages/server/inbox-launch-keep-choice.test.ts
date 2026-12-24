/**
 * The model and effort New message remembers for an agent (`writeLastLaunchChoice`) are the person's own pick: a
 * start the person did not pick for keeps them. What each test guards: a coordinator's `start` (New message's own Send,
 * marked as the coordinator's) and a routine's run never reset the remembered pick, with no choice or with one of
 * their own; the person's Send through the same route still saves theirs. Real launch engine, real compose route, the engine's fake host; no
 * Inbox is started.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { FAKE, fakeLaunchHost } from "../../tests/helpers/fake-launch-host";
import { createInboxCompose } from "./inbox-compose";
import { createInboxLaunch } from "./inbox-launch";
import { readLastLaunchChoice, writeLastLaunchChoice } from "./inbox-launch-choice";
import { createInboxScheduled } from "./inbox-scheduled";
import { createInboxLiveSessions } from "./inbox-sessions";
import { realProcessTimeout } from "../../tests/helpers/real-process-timeout";
realProcessTimeout();

const restore: (() => void)[] = [];
afterEach(() => {
  for (const undo of restore.splice(0).reverse()) undo();
});

function setEnv(name: string, value: string) {
  const before = process.env[name];
  process.env[name] = value;
  restore.push(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

function setup(options: { defaults?: Record<string, { model?: string; effort?: string }> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "plannotator-keep-choice-"));
  restore.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const home = join(root, "home");
  const folder = join(root, "project");
  for (const dir of [dataDir, home, folder]) mkdirSync(dir, { recursive: true });
  setEnv("PLANNOTATOR_DATA_DIR", dataDir);
  setEnv("PLANNOTATOR_TEST_SANDBOX", "1");
  setEnv("PLANNOTATOR_RELAY_URL", "http://127.0.0.1:9");
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ inboxLaunch: { enabled: true, ...(options.defaults ? { defaults: options.defaults } : {}) } }));
  const store = InboxStore.open(dataDir);
  const project = store.ensureProject({ name: "project", root: folder });
  const host = { ...fakeLaunchHost().host, choices: async () => ({ models: ["opus", "sonnet"], efforts: ["low", "high"], effort_word: "Effort", model_efforts: { opus: ["low", "high"], sonnet: ["low"] } }) };
  const launch = createInboxLaunch({
    store,
    live: { runStateOf: () => null },
    dataDir,
    serverSession: "srv",
    homeDir: home,
    platform: "darwin",
    loginEnv: async () => ({ HOME: home, PATH: "" }),
    ownEnv: () => ({ HOME: home, PATH: "" }),
    installDirs: [],
    displayFolder: (path) => path,
    readBody: async (req) => (await req.json()) as Record<string, unknown>,
    json: (body, status = 200) => Response.json(body, { status }),
    onChange: () => {},
    selfCommand: ["plannotator"],
    hosts: () => [host],
  });
  restore.push(() => launch.stop());
  const compose = createInboxCompose({
    store,
    serverSession: "srv",
    live: createInboxLiveSessions({ store, serverSession: "srv", resolveRoot: async (path) => path }),
    resolveProject: async () => project,
    readBody: async (req) => (await req.json()) as Record<string, unknown>,
    json: (body, status = 200) => Response.json(body, { status }),
    launch,
  });
  const note = { coordinator: "crd_1", name: "Ops", host: null, kind: "start" as const };
  /** A coordinator's `start`, as inbox-coordinator-run.ts sends it. */
  const coordinatorStart = (key: string, choice: Record<string, string> = {}) =>
    compose.startForCoordinator({ to: { launch: { agent: FAKE, project_id: project.id, ...choice } }, body: "Fix the flaky test.\nDetails follow.", thread_name: `Flaky test ${key}`, idempotency_key: key }, note);
  /** The person's Send from New message, through the compose route. */
  const personSend = async (key: string, choice: Record<string, string>): Promise<string> => {
    const url = new URL("http://127.0.0.1:4000/api/inbox/messages");
    const res = await compose.route(
      new Request(url, { method: "POST", headers: { host: "127.0.0.1:4000", "Content-Type": "application/json" }, body: JSON.stringify({ to: { launch: { agent: FAKE, project_id: project.id, ...choice } }, body: "Tidy the readme.", idempotency_key: key }) }),
      url,
      true,
    );
    expect(res!.status).toBe(200);
    const answer = (await res!.json()) as { thread_id: string };
    return answer.thread_id;
  };
  /** The launch a thread's root recorded: the model and effort it was started with. */
  const launchOf = (thread: string) => store.message(thread)!.launch!;
  const scheduled = createInboxScheduled({
    store,
    launch,
    on: () => true,
    launchOn: () => launch.settingsState().enabled,
    resolveProject: async () => store.project(project.id)!,
    recordAttachments: async () => [],
    displayFolder: (path) => path,
  });
  restore.push(() => scheduled.stop());
  /** A routine on the agent, with the model it was made with (or none), run once now. */
  const routineRun = async (choice: { model?: string; effort?: string }) => {
    const { record } = await scheduled.create({ name: `Nightly check ${choice.model ?? "default"}`, prompt: "Check the ledger exports.", schedule: null, folder: { project_id: project.id }, agent: FAKE, enabled: true, ...choice }, { kind: "person" });
    const { message } = await scheduled.runNow(record.id, { kind: "person" });
    expect(store.message(message.id)!.launch?.agent).toBe(FAKE);
    return store.message(message.id)!.launch!;
  };
  return { dataDir, coordinatorStart, personSend, routineRun, launchOf };
}

describe("the person's remembered model and effort", () => {
  test("a coordinator's start keeps them, with no choice of its own or with one", async () => {
    const w = setup();
    writeLastLaunchChoice(w.dataDir, FAKE, { model: "opus", effort: "high" });
    const started = await w.coordinatorStart("coordinator-1");
    expect(started.thread_id).toBeTruthy();
    expect(readLastLaunchChoice(w.dataDir, FAKE)).toEqual({ model: "opus", effort: "high" });
    await w.coordinatorStart("coordinator-2", { model: "sonnet", effort: "low" });
    expect(readLastLaunchChoice(w.dataDir, FAKE)).toEqual({ model: "opus", effort: "high" });
  });

  test("a routine's run keeps them, with the routine's own model or with none", async () => {
    const w = setup();
    writeLastLaunchChoice(w.dataDir, FAKE, { model: "opus", effort: "high" });
    await w.routineRun({});
    expect(readLastLaunchChoice(w.dataDir, FAKE)).toEqual({ model: "opus", effort: "high" });
    const run = await w.routineRun({ model: "sonnet", effort: "low" });
    expect(readLastLaunchChoice(w.dataDir, FAKE)).toEqual({ model: "opus", effort: "high" });
    // The run itself used the routine's own model, not the remembered one.
    expect(run.model).toBe("sonnet");
  });

  test("an Inbox default fills only what a start leaves out, and the remembered pick holds the person's own pick, never a default", async () => {
    const w = setup({ defaults: { [FAKE]: { model: "opus", effort: "high" } } });
    writeLastLaunchChoice(w.dataDir, FAKE, { model: "sonnet", effort: "low" });
    // A coordinator's start with nothing of its own: the Inbox default; the remembered pick is not the person's here.
    expect(w.launchOf((await w.coordinatorStart("coordinator-1")).thread_id)).toMatchObject({ model: "opus", effort: "high" });
    // Its own model wins; the default effort stays only if that model takes it (sonnet takes low alone).
    const sonnet = w.launchOf((await w.coordinatorStart("coordinator-2", { model: "sonnet" })).thread_id);
    expect(sonnet.model).toBe("sonnet");
    expect(sonnet.effort).toBeUndefined();
    // An effort of its own, with no model: the default model, that effort.
    expect(w.launchOf((await w.coordinatorStart("coordinator-3", { effort: "low" })).thread_id)).toMatchObject({ model: "opus", effort: "low" });
    expect(readLastLaunchChoice(w.dataDir, FAKE)).toEqual({ model: "sonnet", effort: "low" });

    // The person's Default Send starts on the default and remembers Default, not the default's names.
    expect(w.launchOf(await w.personSend("send-1", {})).model).toBe("opus");
    expect(readLastLaunchChoice(w.dataDir, FAKE)).toEqual({});
    // Their own pick is remembered as today, and wins.
    expect(w.launchOf(await w.personSend("send-2", { model: "sonnet", effort: "low" }))).toMatchObject({ model: "sonnet", effort: "low" });
    expect(readLastLaunchChoice(w.dataDir, FAKE)).toEqual({ model: "sonnet", effort: "low" });
  });

  test("a default set for another agent leaves this agent on its own default", async () => {
    const w = setup({ defaults: { pi: { model: "opus", effort: "high" } } });
    const launched = w.launchOf((await w.coordinatorStart("coordinator-1")).thread_id);
    expect(launched.model).toBeUndefined();
    expect(launched.effort).toBeUndefined();
  });

  test("the person's own Send saves the pick it carries", async () => {
    const w = setup();
    writeLastLaunchChoice(w.dataDir, FAKE, { model: "opus", effort: "high" });
    await w.personSend("send-1", { model: "sonnet", effort: "low" });
    expect(readLastLaunchChoice(w.dataDir, FAKE)).toEqual({ model: "sonnet", effort: "low" });
  });
});
