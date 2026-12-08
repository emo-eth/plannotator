/**
 * Named per-agent pairing profiles (GRO-322): many cloud agents on one
 * computer each keep their own pairing in `<data dir>/agents/<name>.pairing`
 * instead of `PLANNOTATOR_PAIRING` in every command.
 *
 * What can regress: a profile another user can read, a name that leaves
 * `agents/`, a pairing string echoed into the shell's history or stdout, a
 * selected agent silently falling back to `PLANNOTATOR_PAIRING` or to another
 * profile, two sources picked between instead of refused, and `routine
 * --agent <harness>` taken for a profile name.
 *
 * The selection tests run the real CLI against a local door
 * (`PLANNOTATOR_PAIRING_DOOR`): the door records each call's bearer token, so
 * the test sees exactly which agent's profile reached it, with no relay.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { encodeInboxAgentPairing } from "@plannotator/shared/inbox/agent-pairing";
import { stubbedAgentClis } from "../../../tests/helpers/agent-cli-guard";
import { removeStubbedHtml, stubHookDistHtml } from "../../../tests/helpers/hook-dist-stub";
import { stopInboxesUnderWhenGone } from "../../../tests/helpers/inbox-process";
import { NO_BROWSER } from "../../../tests/helpers/no-browser";
import { inboxAgentProfilePath, isInboxAgentName, resolveInboxAgentSelection, saveInboxAgentPairing, takeInboxAgentFlag } from "./inbox-agent-profile";
import { runInboxPairCommand } from "./inbox-pair-command";

const entry = resolve(import.meta.dir, "index.ts");

/** Fake pairing strings, one per agent, so the door's bearer token names which profile was read. */
const pairingOf = (c: string) => encodeInboxAgentPairing({ device_id: "dev_01K7PAIRINGTEST00000000000", token: `tok_${c.repeat(43)}`, secret: `${c === "A" ? "B" : "C"}`.repeat(43) });
const ALPHA = pairingOf("A");
const BETA = pairingOf("Z");
const OTHER = pairingOf("Q");

const roots: string[] = [];
const stubs: string[] = stubHookDistHtml();
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const agents = stubbedAgentClis();

/** A sandbox of its own: home, data dir, and the CLI's env with no pairing inherited. */
function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plannotator-agent-profile-")));
  roots.push(root);
  stopInboxesUnderWhenGone(root);
  const home = join(root, "home");
  const dataDir = join(root, "data");
  mkdirSync(home);
  mkdirSync(dataDir);
  const env = (extra: Record<string, string> = {}) => ({
    ...agents.env,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    HOME: home,
    USERPROFILE: home,
    PLANNOTATOR_DATA_DIR: dataDir,
    PLANNOTATOR_BROWSER: NO_BROWSER,
    PLANNOTATOR_INBOX_CONNECT: "0",
    PLANNOTATOR_UPDATE_CHECK: "0",
    ...extra,
  });
  const cli = (args: string[], options: { env?: Record<string, string>; stdin?: string } = {}) => {
    const [cmd, spawnOptions] = spawnArgs(args, options);
    const run = Bun.spawnSync(cmd as string[], spawnOptions as Parameters<typeof Bun.spawnSync>[1]);
    return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
  };
  const spawnArgs = (args: string[], options: { env?: Record<string, string>; stdin?: string } = {}) => [[process.execPath, "run", entry, ...args], {
    cwd: root,
    stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
    env: env(options.env),
  }] as const;
  /** Await it, so a door served by this test's process can answer (Bun.spawnSync would block that event loop). */
  const cliAsync = async (args: string[], options: { env?: Record<string, string>; stdin?: string } = {}) => {
    const [cmd, spawnOptions] = spawnArgs(args, options);
    const child = Bun.spawn(cmd as string[], spawnOptions as Parameters<typeof Bun.spawn>[1]);
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, stdout, stderr };
  };
  const profile = (name: string) => inboxAgentProfilePath(dataDir, name);
  const write = (name: string, pairing: string, mode = 0o600) => {
    mkdirSync(join(dataDir, "agents"), { recursive: true, mode: 0o700 });
    writeFileSync(profile(name), pairing, { mode });
    chmodSync(profile(name), mode);
  };
  return { root, home, dataDir, env, cli, cliAsync, profile, write };
}

/** A door that records each bearer token it was called with, and answers a whoami-shaped result. */
function door() {
  const tokens: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      tokens.push(request.headers.get("authorization") ?? "");
      await request.text();
      return Response.json({ result: { content: [{ type: "text", text: "ok" }], structuredContent: { name: "test" } } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, tokens, stop: () => server.stop(true) };
}

describe("plannotator inbox pair", () => {
  test("saves the string to agents/<name>.pairing, mode 0600, and never prints it", async () => {
    const w = world();
    const out: string[] = [];
    const err: string[] = [];
    const code = await runInboxPairCommand(["--agent", "alpha-bot"], {
      dataDir: w.dataDir,
      stdin: async () => `${ALPHA}\n`,
      out: (text) => void out.push(text),
      err: (text) => void err.push(text),
    });
    expect([code, err]).toEqual([0, []]);
    const path = w.profile("alpha-bot");
    expect(out).toHaveLength(1);
    expect(out[0]!.endsWith("\n")).toBe(true);
    expect(out[0]!.split("\n").filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({ agent: "alpha-bot", saved: path });
    expect(out[0]!.includes(ALPHA)).toBe(false);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(w.dataDir, "agents")).mode & 0o777).toBe(0o700);
    expect(readFileSync(path, "utf8") === ALPHA).toBe(true);
    expect(readdirSync(join(w.dataDir, "agents")).filter((file) => file.endsWith(".tmp"))).toEqual([]);
  }, 30_000);

  test("pairs the same name again, replacing the profile", async () => {
    const w = world();
    expect((await runInboxPairCommand(["--agent", "bot"], { dataDir: w.dataDir, stdin: async () => ALPHA, out: () => {}, err: () => {} }))).toBe(0);
    expect((await runInboxPairCommand(["--agent=bot"], { dataDir: w.dataDir, stdin: async () => BETA, out: () => {}, err: () => {} }))).toBe(0);
    expect(readFileSync(w.profile("bot"), "utf8") === BETA).toBe(true);
  });

  test("a cut-off string is refused with invalid_pairing and writes nothing", async () => {
    const w = world();
    for (const text of ["", "\n", "plannotator-pairing-1.not-base64", "plannotator-pairing-2.abc"]) {
      const err: string[] = [];
      const out: string[] = [];
      const code = await runInboxPairCommand(["--agent", "bot"], { dataDir: w.dataDir, stdin: async () => text, out: (t) => void out.push(t), err: (t) => void err.push(t) });
      expect(code).toBe(2);
      expect(err.join("")).toStartWith("invalid_pairing: ");
      expect(out).toEqual([]);
      expect(existsSync(w.profile("bot"))).toBe(false);
    }
    expect(existsSync(join(w.dataDir, "agents"))).toBe(false);
  });

  test("bad names are refused: no traversal, no spaces, no leading dash, nothing over 64", () => {
    for (const name of ["", "../evil", "a/b", "a b", "-lead", ".dot", "x".repeat(65)]) expect(isInboxAgentName(name)).toBe(false);
    for (const name of ["a", "A1", "bot-1", "bot_1", "x".repeat(64)]) expect(isInboxAgentName(name)).toBe(true);
  });

  test("the CLI refuses a bad name with exit 2 and creates no profile outside agents/", () => {
    const w = world();
    for (const name of ["../evil", "a b", "-lead", "x".repeat(65)]) {
      const run = w.cli(["inbox", "pair", "--agent", name], { stdin: ALPHA });
      expect(run.code).toBe(2);
      expect(run.stderr).toStartWith("invalid_agent_name: ");
      expect(existsSync(join(w.root, "evil.pairing"))).toBe(false);
    }
    expect(existsSync(join(w.dataDir, "agents"))).toBe(false);
  }, 30_000);

  test("the CLI reads the string from stdin, not from argv", () => {
    const w = world();
    const run = w.cli(["inbox", "pair", "--agent", "bot"], { stdin: `${ALPHA}\n` });
    expect(run.code).toBe(0);
    expect(run.stdout.trim().split("\n")).toHaveLength(1);
    expect(run.stdout.includes(ALPHA)).toBe(false);
    expect(readFileSync(w.profile("bot"), "utf8") === ALPHA).toBe(true);
  }, 30_000);

  test("it needs --agent", async () => {
    const w = world();
    const err: string[] = [];
    expect(await runInboxPairCommand([], { dataDir: w.dataDir, stdin: async () => ALPHA, err: (t) => void err.push(t) })).toBe(2);
    expect(err.join("")).toStartWith("invalid_agent_name: ");
  });
});

describe("selecting a profile", () => {
  test("--agent takes the flag out where it means a profile, and leaves routine's --agent alone", () => {
    expect(takeInboxAgentFlag(["inbox", "call", "send_message", "--agent", "bot", "{}"], 2)).toEqual({ ok: true, argv: ["inbox", "call", "send_message", "{}"], agent: "bot" });
    expect(takeInboxAgentFlag(["card", "--agent=bot", "list"], 1)).toEqual({ ok: true, argv: ["card", "list"], agent: "bot" });
    expect(takeInboxAgentFlag(["inbox", "call", "--agent"], 2)).toMatchObject({ ok: false, code: "invalid_agent_name" });
    expect(takeInboxAgentFlag(["inbox", "call", "--agent", "a", "--agent", "b"], 2)).toMatchObject({ ok: false, code: "invalid_agent_name" });
  });

  test("no agent selected: today's behavior, no profile read even beside PLANNOTATOR_PAIRING", () => {
    const w = world();
    w.write("alpha", ALPHA);
    const selection = resolveInboxAgentSelection(["inbox", "call", "whoami"], { PLANNOTATOR_PAIRING: OTHER }, w.dataDir);
    expect(selection).toEqual({ ok: true, argv: ["inbox", "call", "whoami"] });
  });

  test("the flag selects one of two profiles, and the variable selects the same one", () => {
    const w = world();
    w.write("alpha", ALPHA);
    w.write("beta", BETA);
    expect(resolveInboxAgentSelection(["inbox", "call", "whoami", "--agent", "beta"], {}, w.dataDir)).toMatchObject({ ok: true, argv: ["inbox", "call", "whoami"], pairing: BETA });
    expect(resolveInboxAgentSelection(["card", "list"], { PLANNOTATOR_AGENT: "alpha" }, w.dataDir)).toMatchObject({ ok: true, pairing: ALPHA });
    expect(resolveInboxAgentSelection(["routine", "list", "--agent", "codex"], { PLANNOTATOR_AGENT: "alpha" }, w.dataDir)).toMatchObject({ ok: true, argv: ["routine", "list", "--agent", "codex"], pairing: ALPHA });
  });

  test("the flag wins over PLANNOTATOR_AGENT", () => {
    const w = world();
    w.write("alpha", ALPHA);
    w.write("beta", BETA);
    expect(resolveInboxAgentSelection(["inbox", "call", "whoami", "--agent", "beta"], { PLANNOTATOR_AGENT: "alpha" }, w.dataDir)).toMatchObject({ ok: true, pairing: BETA });
  });

  test("a missing profile is agent_not_paired, even with another profile and PLANNOTATOR_PAIRING present", () => {
    const w = world();
    w.write("alpha", ALPHA);
    const missing = resolveInboxAgentSelection(["inbox", "call", "whoami", "--agent", "gamma"], {}, w.dataDir);
    expect(missing).toMatchObject({ ok: false, code: "agent_not_paired", exit: 1 });
    expect(!missing.ok && missing.message).toContain(`No pairing for agent "gamma" at ${w.profile("gamma")}`);
    expect(resolveInboxAgentSelection(["inbox", "call", "whoami", "--agent", "gamma"], { PLANNOTATOR_PAIRING: OTHER }, w.dataDir)).toMatchObject({ ok: false, code: "agent_conflict", exit: 2 });
  });

  test("a profile other users can read is refused unread (agent_profile_unsafe)", () => {
    const w = world();
    w.write("wide", BETA, 0o644);
    const refused = resolveInboxAgentSelection(["inbox", "call", "whoami", "--agent", "wide"], {}, w.dataDir);
    expect(refused).toMatchObject({ ok: false, code: "agent_profile_unsafe", exit: 1 });
    expect(!refused.ok && refused.message).toContain("has mode 644");
  });

  test("a profile with a cut-off string is agent_profile_invalid", () => {
    const w = world();
    w.write("cut", "plannotator-pairing-1.nope");
    expect(resolveInboxAgentSelection(["inbox", "call", "whoami", "--agent", "cut"], {}, w.dataDir)).toMatchObject({ ok: false, code: "agent_profile_invalid", exit: 1 });
  });

  test("a symlink is not a profile", () => {
    const w = world();
    w.write("alpha", ALPHA);
    mkdirSync(join(w.dataDir, "agents"), { recursive: true });
    // A symlink to the real profile: lstat sees the link, never the file behind it.
    const linked = w.profile("linked");
    Bun.spawnSync(["ln", "-s", w.profile("alpha"), linked]);
    expect(resolveInboxAgentSelection(["inbox", "call", "whoami", "--agent", "linked"], {}, w.dataDir)).toMatchObject({ ok: false, code: "agent_profile_unsafe", exit: 1 });
  });

  test("--help answers without needing the profile", () => {
    const w = world();
    expect(resolveInboxAgentSelection(["inbox", "call", "--help", "--agent", "missing"], {}, w.dataDir)).toEqual({ ok: true, argv: ["inbox", "call", "--help"] });
  });

  test("saveInboxAgentPairing keeps the folder 0700 even when it existed wider", () => {
    const w = world();
    const dir = join(w.dataDir, "agents");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    expect(saveInboxAgentPairing({ name: "alpha", pairing: ALPHA, dataDir: w.dataDir })).toMatchObject({ ok: true });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(w.profile("alpha")).mode & 0o777).toBe(0o600);
  });
});

describe("the CLI hands the selected profile to the paired call", () => {
  test("--agent alpha and --agent beta reach the door as their own pairing's token", async () => {
    const w = world();
    w.write("alpha", ALPHA);
    w.write("beta", BETA);
    const d = door();
    try {
      const alpha = await w.cliAsync(["inbox", "call", "whoami", "--agent", "alpha"], { env: { PLANNOTATOR_PAIRING_DOOR: d.url } });
      expect([alpha.code, alpha.stderr]).toEqual([0, ""]);
      expect(JSON.parse(alpha.stdout)).toEqual({ name: "test" });
      const beta = await w.cliAsync(["inbox", "call", "whoami", "--agent", "beta"], { env: { PLANNOTATOR_PAIRING_DOOR: d.url } });
      expect(beta.code).toBe(0);
      expect(d.tokens).toEqual([`Bearer tok_${"A".repeat(43)}`, `Bearer tok_${"Z".repeat(43)}`]);
    } finally {
      d.stop();
    }
  }, 30_000);

  test("PLANNOTATOR_AGENT selects the profile, and the flag beats it", async () => {
    const w = world();
    w.write("alpha", ALPHA);
    w.write("beta", BETA);
    const d = door();
    try {
      expect((await w.cliAsync(["inbox", "call", "whoami"], { env: { PLANNOTATOR_PAIRING_DOOR: d.url, PLANNOTATOR_AGENT: "alpha" } })).code).toBe(0);
      expect((await w.cliAsync(["inbox", "call", "whoami", "--agent", "beta"], { env: { PLANNOTATOR_PAIRING_DOOR: d.url, PLANNOTATOR_AGENT: "alpha" } })).code).toBe(0);
      expect(d.tokens).toEqual([`Bearer tok_${"A".repeat(43)}`, `Bearer tok_${"Z".repeat(43)}`]);
    } finally {
      d.stop();
    }
  }, 30_000);

  test("a missing profile makes no call, even with another profile present", () => {
    const w = world();
    w.write("alpha", ALPHA);
    const d = door();
    try {
      const run = w.cli(["inbox", "call", "whoami", "--agent", "gamma"], { env: { PLANNOTATOR_PAIRING_DOOR: d.url } });
      expect(run.code).toBe(1);
      expect(run.stderr).toStartWith("agent_not_paired: ");
      expect(run.stderr).toContain(`No pairing for agent "gamma" at ${w.profile("gamma")}`);
      expect(d.tokens).toEqual([]);
    } finally {
      d.stop();
    }
  }, 30_000);

  test("a selected agent beside PLANNOTATOR_PAIRING is agent_conflict and makes no call", () => {
    const w = world();
    w.write("alpha", ALPHA);
    const d = door();
    try {
      const run = w.cli(["inbox", "call", "whoami", "--agent", "alpha"], { env: { PLANNOTATOR_PAIRING_DOOR: d.url, PLANNOTATOR_PAIRING: OTHER } });
      expect(run.code).toBe(2);
      expect(run.stderr).toStartWith("agent_conflict: ");
      expect(d.tokens).toEqual([]);
    } finally {
      d.stop();
    }
  }, 30_000);

  test("a profile other users can read is refused, and makes no call", () => {
    const w = world();
    w.write("alpha", ALPHA, 0o644);
    const d = door();
    try {
      const run = w.cli(["inbox", "call", "whoami", "--agent", "alpha"], { env: { PLANNOTATOR_PAIRING_DOOR: d.url } });
      expect(run.code).toBe(1);
      expect(run.stderr).toStartWith("agent_profile_unsafe: ");
      expect(d.tokens).toEqual([]);
    } finally {
      d.stop();
    }
  }, 30_000);

  test("with no agent selected, PLANNOTATOR_PAIRING works exactly as before", async () => {
    const w = world();
    w.write("alpha", ALPHA);
    const d = door();
    try {
      const run = await w.cliAsync(["inbox", "call", "whoami"], { env: { PLANNOTATOR_PAIRING_DOOR: d.url, PLANNOTATOR_PAIRING: OTHER } });
      expect(run.code).toBe(0);
      expect(d.tokens).toEqual([`Bearer tok_${"Q".repeat(43)}`]);
    } finally {
      d.stop();
    }
  }, 30_000);

  test("routine keeps --agent <harness>: with no PLANNOTATOR_AGENT it is not a profile, and --help needs none", () => {
    const w = world();
    expect(resolveInboxAgentSelection(["routine", "create", "--agent", "codex"], {}, w.dataDir)).toEqual({ ok: true, argv: ["routine", "create", "--agent", "codex"] });
    const help = w.cli(["routine", "--help"], { env: { PLANNOTATOR_AGENT: "missing" } });
    expect(help.code).toBe(0);
    expect(help.stderr).toBe("");
  }, 30_000);
});

afterAll(() => removeStubbedHtml(stubs));
