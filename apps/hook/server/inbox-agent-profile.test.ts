/** Two cloud agents sharing a folder must never post as one another, or fall back to the local Inbox. */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeInboxAgentPairing } from "@plannotator/shared/inbox/agent-pairing";
import { stubbedAgentClis } from "../../../tests/helpers/agent-cli-guard";
import { removeStubbedHtml, stubHookDistHtml } from "../../../tests/helpers/hook-dist-stub";
import { doorCleanups, doorWorld } from "../../../tests/helpers/inbox-agent-door-world";
import { NO_BROWSER } from "../../../tests/helpers/no-browser";
import { resolveInboxAgentSelection, saveInboxAgentPairing } from "./inbox-agent-profile";

const cleanups = doorCleanups();
let stubs: string[];
beforeAll(() => { stubs = stubHookDistHtml(); });
afterAll(() => removeStubbedHtml(stubs));
afterEach(() => cleanups.run());
const agents = stubbedAgentClis();
const pairing = (letter: string) => encodeInboxAgentPairing({ device_id: "dev_01K7PAIRINGTEST00000000000", token: `tok_${letter.repeat(43)}`, secret: "X".repeat(43) });

function machine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-agent-profile-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const dir = join(dataDir, "agents");
  const path = join(dir, "bot.pairing");
  const select = (argv: string[], env: Record<string, string> = {}) => resolveInboxAgentSelection(argv, env, () => dataDir);
  const cli = async (argv: string[], env: Record<string, string> = {}, stdin?: string) => {
    const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, "index.ts"), ...argv], {
      cwd: root,
      env: {
        ...agents.env, HOME: root, TMPDIR: tmpdir(), PLANNOTATOR_DATA_DIR: dataDir, PLANNOTATOR_BROWSER: NO_BROWSER,
        PLANNOTATOR_INBOX_CONNECT: "0", PLANNOTATOR_UPDATE_CHECK: "0", PLANNOTATOR_RELAY_URL: "http://127.0.0.1:9", ...env,
      },
      stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  };
  return { root, dataDir, dir, path, select, cli };
}

test("stdin selects the right identity through the agent door, including after --origin and with a local Inbox enabled", async () => {
  const w = await doorWorld(cleanups);
  const { cli, path } = machine();
  const door = { PLANNOTATOR_PAIRING_DOOR: w.base };
  const first = (await w.call("/api/inbox/cloud-agents", { name: "Nightly", preset: "other" })).json.pairing;
  const second = (await w.call("/api/inbox/cloud-agents", { name: "Reviewer", preset: "other" })).json.pairing;
  const saved = await cli(["inbox", "pair", "--agent", "bot"], {}, `${first}\n`);
  expect([saved.code, saved.stderr]).toEqual([0, ""]);
  expect(JSON.parse(saved.stdout)).toEqual({ agent: "bot", saved: path });
  expect((await cli(["inbox", "pair", "--agent=review"], {}, second)).code).toBe(0);
  const env = { ...door, PLANNOTATOR_AGENT: "bot" };
  const who = ["inbox", "call", "whoami"];
  expect(JSON.parse((await cli(who, env)).stdout).name).toBe("Nightly");
  expect(JSON.parse((await cli(["--origin", "zcode", ...who, "--agent", "review"], env)).stdout).name).toBe("Reviewer");
  expect(JSON.parse((await cli(who, { ...door, PLANNOTATOR_PAIRING: first })).stdout).name).toBe("Nightly");
  const projects = await cli(["inbox", "projects", "--json", "--agent=bot"], { ...door, PLANNOTATOR_TEST_INBOX_ON: "1" });
  expect(JSON.parse(projects.stdout).projects.some((p: { root: string }) => p.root === w.project)).toBe(true);
  const missing = await cli([...who, "--agent", "missing"], env);
  expect([missing.code, missing.stdout]).toEqual([1, ""]);
  expect(missing.stderr).toStartWith("agent_not_paired:");
  expect(missing.stderr).toContain("plannotator inbox pair --agent missing");
  const conflict = await cli(who, { ...env, PLANNOTATOR_PAIRING: second });
  expect([conflict.code, conflict.stdout]).toEqual([2, ""]);
  expect(conflict.stderr).toStartWith("agent_conflict:");
}, 30_000);

test("concurrent pair commands replace a private file without truncating an open reader's copy", async () => {
  const { cli, dir, dataDir, path } = machine();
  mkdirSync(dir, { recursive: true });
  const original = pairing("A");
  expect(saveInboxAgentPairing(dataDir, "bot", original).ok).toBe(true);
  const fd = openSync(path, "r");
  try {
    const replacements = [pairing("B"), pairing("C")];
    const runs = await Promise.all(replacements.map((text) => cli(["inbox", "pair", "--agent", "bot"], {}, text)));
    expect(runs.map((run) => run.code)).toEqual([0, 0]);
    expect(readFileSync(fd, "utf8") === original).toBe(true);
    expect(replacements.includes(readFileSync(path, "utf8"))).toBe(true);
    expect(readdirSync(dir)).toEqual(["bot.pairing"]);
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  } finally {
    closeSync(fd);
  }
}, 30_000);

test("bad stdin leaves the old pairing alone; a string passed as an argument is never echoed", async () => {
  const { cli, dataDir, path } = machine();
  const original = pairing("A");
  saveInboxAgentPairing(dataDir, "bot", original);
  const pair = ["inbox", "pair", "--agent", "bot"];
  const cut = pairing("B").slice(0, -5);
  const bad = await cli(pair, {}, cut);
  expect([bad.code, bad.stdout, bad.stderr.includes(cut)]).toEqual([2, "", false]);
  expect(bad.stderr).toStartWith("invalid_pairing:");
  const extra = await cli([...pair, cut]);
  expect([extra.code, extra.stdout, extra.stderr.includes(cut)]).toEqual([2, "", false]);
  expect(readFileSync(path, "utf8") === original).toBe(true);
}, 30_000);

test("bad names, duplicate flags and traversal cannot select a different profile", () => {
  const { select, dataDir } = machine();
  for (const name of ["", "../evil", "a/b", "a b", "-lead", ".dot", "x".repeat(65)]) {
    expect(saveInboxAgentPairing(dataDir, name, pairing("A"))).toMatchObject({ code: "invalid_agent_name" });
    expect(select(["card", "list"], { PLANNOTATOR_AGENT: name })).toMatchObject({ code: "invalid_agent_name" });
  }
  expect(existsSync(dataDir)).toBe(false);
  for (const flags of [["--agent"], ["--agent", "a", "--agent=b"]]) {
    expect(select(["inbox", "call", ...flags])).toMatchObject({ code: "invalid_agent_name" });
  }
});

test("help needs no pairing, routine keeps its harness, other commands keep their own --agent", () => {
  const { select } = machine();
  const env = { PLANNOTATOR_AGENT: "missing" };
  expect(select(["inbox", "call", "--agent", "missing", "--help"])).toMatchObject({ pairedHelp: true });
  expect(select(["routine", "create", "--agent", "codex"], {})).toEqual({ ok: true });
  expect(select(["routine", "create", "--agent", "codex", "--prompt", "--help"], env)).toMatchObject({ code: "agent_not_paired" });
  expect(select(["card", "create", "--title", "--help"], env)).toMatchObject({ code: "agent_not_paired" });
  expect(select(["routine", "--help"], env)).toEqual({ ok: true });
  expect(select(["space", "list", "--agent", "alice"], env)).toEqual({ ok: true });
  for (const name of ["swarm", "canvas", "capability", "pulls", "steps", "export-decisions", "icon", "rows"]) {
    expect(select(["inbox", name, "--agent", "missing"])).toMatchObject({ code: "agent_not_paired" });
  }
});

test.skipIf(process.platform === "win32")("a public, damaged or linked profile is refused, including a link to another agent", () => {
  const { dataDir, dir, path, select, root } = machine();
  const read = () => select(["inbox", "call", "whoami", "--agent", "bot"]);
  saveInboxAgentPairing(dataDir, "bot", pairing("A"));
  chmodSync(path, 0o644);
  expect(read()).toMatchObject({ code: "agent_profile_unsafe" });
  chmodSync(path, 0o600);
  writeFileSync(path, "cut");
  expect(read()).toMatchObject({ code: "agent_profile_invalid" });
  rmSync(path);
  saveInboxAgentPairing(dataDir, "other", pairing("B"));
  symlinkSync(join(dir, "other.pairing"), path);
  expect(read()).toMatchObject({ code: "agent_profile_unsafe" });
  expect(saveInboxAgentPairing(dataDir, "bot", pairing("C"))).toMatchObject({ code: "agent_profile_unsafe" });
  rmSync(dir, { recursive: true });
  symlinkSync(root, dir);
  expect(read()).toMatchObject({ code: "agent_profile_unsafe" });
  expect(saveInboxAgentPairing(dataDir, "bot", pairing("C"))).toMatchObject({ code: "agent_profile_unsafe" });
  expect(existsSync(join(root, "bot.pairing"))).toBe(false);
});
