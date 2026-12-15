/**
 * `plannotator inbox state …` (GRO-509): the agents' way to read, set and list a thread's lifecycle state. What can
 * regress is a parser that sets a state the person did not ask for, a request that goes to the wrong route or
 * carries the wrong body, an undo line that does not put the thread back, a refusal that reads as success, and an
 * older Inbox that reads as a plain error. The routes are faked: their rules are the store's (inbox-lifecycle tests).
 */
import { describe, expect, test } from "bun:test";
import type { InboxLifecycleListItem, InboxLifecycleState, InboxLifecycleWrite, InboxRowLifecycle } from "@plannotator/core/inbox-lifecycle";
import { INBOX_COMMAND_USAGE, INBOX_STATE_USAGE, isSubcommandHelpInvocation } from "./cli";
import type { InboxRouteFetch } from "./inbox-route-fetch";
import { type ParsedStateCommand, parseStateCommand, runInboxStateCommand } from "./inbox-state-command";

const THREAD = "msg_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PROJECT = "prj_01BX5ZZKBKACTAV9WEVGEMMVRZ";
const AT = "2026-12-10T09:00:00.000Z";

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

type Reply = { status?: number; body: unknown } | (() => Response);

/** A fake Inbox: `routes` answers by "<METHOD> <path>"; any other request is what an older Inbox says. */
async function run(argv: string[], routes: Record<string, Reply>, extra: { json?: boolean; fetchRoute?: boolean } = {}) {
  const calls: Call[] = [];
  const fetchRoute: InboxRouteFetch = async (path, init) => {
    const method = init?.method ?? "GET";
    calls.push({ method, path, body: init?.body === undefined ? null : (JSON.parse(init.body) as Record<string, unknown>) });
    const reply = routes[`${method} ${path}`];
    if (typeof reply === "function") return reply();
    if (!reply) return Response.json({ error: "Not found", code: "not_found" }, { status: 404 });
    return Response.json(reply.body, { status: reply.status ?? 200 });
  };
  const stdout: string[] = [];
  const stderr: string[] = [];
  let ensured = 0;
  const code = await runInboxStateCommand(argv, {
    json: extra.json === true,
    ensureRunning: async () => {
      ensured++;
      throw new Error("no Inbox in this test");
    },
    fetchRoute,
    out: (text) => void stdout.push(text),
    err: (text) => void stderr.push(text),
  });
  return { code, calls, ensured, stdout: stdout.join(""), stderr: stderr.join("") };
}

const lifecycle = (state: InboxLifecycleState, extra: Partial<InboxRowLifecycle> = {}): InboxRowLifecycle => ({ state, moved_at: AT, ...extra });
const read = (state: InboxLifecycleState, extra: Partial<InboxRowLifecycle> = {}): Reply => ({ body: { thread_id: THREAD, lifecycle: lifecycle(state, extra) } });
const written = (before: InboxLifecycleWrite["before"], after: InboxRowLifecycle): Reply => ({ body: { thread_id: THREAD, before, lifecycle: after } satisfies InboxLifecycleWrite });
const mark = (state: "finished" | "rejected" | "working" | "stalled", by: "person" | "agent" = "agent") => ({ state, at: AT, by });

const GET = `GET /api/inbox/threads/${THREAD}/lifecycle`;
const POST = `POST /api/inbox/threads/${THREAD}/lifecycle`;

describe("plannotator inbox state: parse", () => {
  test("reads, sets each of the four marks, and clears", () => {
    expect(parseStateCommand([THREAD])).toEqual({ ok: true, op: "get", thread: THREAD });
    for (const state of ["finished", "rejected", "working", "stalled"] as const) {
      expect(parseStateCommand([THREAD, state])).toEqual({ ok: true, op: "set", thread: THREAD, state });
    }
    expect(parseStateCommand([THREAD, "clear"])).toEqual({ ok: true, op: "set", thread: THREAD, state: null });
  });

  test("takes a note as two words or with =, before or after the state", () => {
    const set: ParsedStateCommand = { ok: true, op: "set", thread: THREAD, state: "rejected", note: "Out of scope: the owner dropped it." };
    expect(parseStateCommand([THREAD, "rejected", "--note", "Out of scope: the owner dropped it."])).toEqual(set);
    expect(parseStateCommand([THREAD, "rejected", "--note=Out of scope: the owner dropped it."])).toEqual(set);
    expect(parseStateCommand(["--note", "Out of scope: the owner dropped it.", THREAD, "rejected"])).toEqual(set);
    // The value keeps its own = signs.
    expect(parseStateCommand([THREAD, "stalled", "--note=a=b"])).toMatchObject({ note: "a=b" });
  });

  test("lists with no state, one, several (commas or spaces), a project and a limit", () => {
    expect(parseStateCommand(["--list"])).toEqual({ ok: true, op: "list", states: [] });
    expect(parseStateCommand(["--list", "stalled"])).toEqual({ ok: true, op: "list", states: ["stalled"] });
    expect(parseStateCommand(["--list", "action,working"])).toEqual({ ok: true, op: "list", states: ["action", "working"] });
    expect(parseStateCommand(["--list", "action", "stalled", "action"])).toEqual({ ok: true, op: "list", states: ["action", "stalled"] });
    expect(parseStateCommand(["--project", PROJECT, "--limit", "25", "--list", "finished"])).toEqual({ ok: true, op: "list", states: ["finished"], project: PROJECT, limit: 25 });
    expect(parseStateCommand(["--list", "--project=" + PROJECT, "--limit=1000"])).toEqual({ ok: true, op: "list", states: [], project: PROJECT, limit: 1000 });
  });

  test("every usage error is refused, and action cannot be set by hand", () => {
    const bad: string[][] = [
      [],
      ["--json"],
      [THREAD, "finished", "rejected"],
      [THREAD, "done"],
      [THREAD, "action"],
      [THREAD, "clear", "--note", "x"],
      [THREAD, "--note", "x"],
      [THREAD, "finished", "--note"],
      [THREAD, "finished", "--note="],
      [THREAD, "finished", "--note", "a", "--note", "b"],
      [THREAD, "finished", "--note", "x".repeat(501)],
      [THREAD, "finished", "--force"],
      [THREAD, "--list"],
      ["--list", "done"],
      ["--list", "action,done"],
      ["--list", "--note", "x"],
      ["--list", "--project"],
      ["--list", "--limit", "0"],
      ["--list", "--limit", "1001"],
      ["--list", "--limit", "ten"],
      [THREAD, "finished", "--project", PROJECT],
      [THREAD, "--limit", "5"],
    ];
    for (const argv of bad) expect([argv, parseStateCommand(argv).ok]).toEqual([argv, false]);
    expect(parseStateCommand([THREAD, "finished", "--note", "x".repeat(500)]).ok).toBe(true);
  });

  test("a bad command exits 2 with the usage and sends nothing; --help prints the usage", async () => {
    for (const argv of [[], [THREAD, "done"], ["--list", "--limit", "0"]]) {
      const bad = await run(argv, {});
      expect([bad.code, bad.calls.length, bad.ensured, bad.stderr.endsWith(`${INBOX_STATE_USAGE}\n`)]).toEqual([2, 0, 0, true]);
    }
    const help = await run([THREAD, "--help"], {});
    expect([help.code, help.stdout, help.stderr, help.calls.length]).toEqual([0, `${INBOX_STATE_USAGE}\n`, "", 0]);
  });

  test("the Inbox's usage names the command, and `inbox state --help` is its own usage", () => {
    expect(INBOX_COMMAND_USAGE).toContain("  plannotator inbox state --list [<state>...] [--project <project id>] [--limit <n>] [--json]");
    expect(isSubcommandHelpInvocation(["inbox", "state", "--help"])).toBeNull();
    // Each form the usage names is one the parser takes.
    for (const line of INBOX_STATE_USAGE.split("\n").filter((text) => text.startsWith("  plannotator inbox state "))) {
      const forms = line.includes("finished |") ? ["finished", "rejected", "working", "stalled", "clear"].map((word) => [THREAD, word]) : line.includes("--list") ? [["--list"]] : [[THREAD]];
      for (const argv of forms) expect([line, argv, parseStateCommand(argv).ok]).toEqual([line, argv, true]);
    }
  });
});

describe("plannotator inbox state: reading", () => {
  test("prints the state, when it moved, and the mark behind it", async () => {
    const plain = await run([THREAD], { [GET]: read("working") });
    expect([plain.code, plain.stdout, plain.stderr, plain.calls]).toEqual([0, `${THREAD}: working\n  moved ${AT}\n`, "", [{ method: "GET", path: `/api/inbox/threads/${THREAD}/lifecycle`, body: null }]]);
    const marked = await run([THREAD], { [GET]: read("rejected", { mark: { ...mark("rejected"), note: "Dropped by the owner." } }) });
    expect(marked.stdout).toBe(`${THREAD}: rejected\n  moved ${AT}\n  marked rejected by agent at ${AT}: Dropped by the owner.\n`);
    // A fake route stands in for the Inbox: nothing started one.
    expect(marked.ensured).toBe(0);
  });

  test("--json prints the route's answer whole", async () => {
    const answer = { thread_id: THREAD, lifecycle: lifecycle("stalled", { mark: mark("stalled", "person") }) };
    const json = await run([THREAD], { [GET]: { body: answer } }, { json: true });
    expect([json.code, JSON.parse(json.stdout)]).toEqual([0, answer]);
  });
});

describe("plannotator inbox state: setting", () => {
  test("finishing an open thread says what changed and how to undo it (the undo reopens it)", async () => {
    const done = await run([THREAD, "finished"], {
      [GET]: read("stalled", { mark: mark("stalled") }),
      [POST]: written({ mark: mark("stalled"), archived: false }, lifecycle("finished", { mark: mark("finished") })),
    });
    expect([done.code, done.stderr, done.calls[1]]).toEqual([0, "", { method: "POST", path: `/api/inbox/threads/${THREAD}/lifecycle`, body: { state: "finished" } }]);
    expect(done.stdout).toBe(`${THREAD}: stalled -> finished\nTo undo: plannotator inbox state ${THREAD} stalled\n`);
  });

  test("each of the four marks is posted as given, and the note goes with it", async () => {
    for (const state of ["finished", "rejected", "working", "stalled"] as const) {
      const done = await run([THREAD, state, "--note", "Because."], {
        [GET]: read("action"),
        [POST]: written({ mark: null, archived: false }, lifecycle(state)),
      });
      expect([state, done.code, done.calls.at(-1)?.body]).toEqual([state, 0, { state, note: "Because." }]);
      expect(done.stdout.split("\n")[0]).toBe(`${THREAD}: action -> ${state}`);
    }
  });

  test("the undo of a close is the mark the thread had, or the state it read, and an archived thread's is its close", async () => {
    // Open and unmarked: working puts it back (a thread something waits on reads as action again).
    const fromOpen = await run([THREAD, "rejected"], { [GET]: read("working"), [POST]: written({ mark: null, archived: false }, lifecycle("rejected", { mark: mark("rejected") })) });
    expect(fromOpen.stdout).toContain(`To undo: plannotator inbox state ${THREAD} working\n`);
    // Finished by an older Inbox (no mark) and now reopened: the undo finishes it again.
    const reopened = await run([THREAD, "working"], { [GET]: read("finished"), [POST]: written({ mark: null, archived: true }, lifecycle("working", { mark: mark("working") })) });
    expect(reopened.stdout).toBe(`${THREAD}: finished -> working\nTo undo: plannotator inbox state ${THREAD} finished\n`);
    // Rejected, then marked finished: the undo is rejected.
    const swapped = await run([THREAD, "finished"], { [GET]: read("rejected", { mark: mark("rejected") }), [POST]: written({ mark: mark("rejected"), archived: true }, lifecycle("finished", { mark: mark("finished") })) });
    expect(swapped.stdout).toContain(`To undo: plannotator inbox state ${THREAD} rejected\n`);
  });

  test("clear sends a null state, and its undo is the mark it removed", async () => {
    const cleared = await run([THREAD, "clear"], { [GET]: read("stalled", { mark: mark("stalled") }), [POST]: written({ mark: mark("stalled"), archived: false }, lifecycle("working")) });
    expect(cleared.calls.at(-1)?.body).toEqual({ state: null });
    expect(cleared.stdout).toBe(`${THREAD}: stalled -> working\nTo undo: plannotator inbox state ${THREAD} stalled\n`);
    // Nothing to clear: nothing to undo.
    const none = await run([THREAD, "clear"], { [GET]: read("working"), [POST]: written({ mark: null, archived: false }, lifecycle("working")) });
    expect(none.stdout).toBe(`${THREAD}: working -> working\n`);
  });

  test("says so when something waiting on the person keeps the thread open", async () => {
    const held = await run([THREAD, "working"], { [GET]: read("action"), [POST]: written({ mark: null, archived: false }, lifecycle("action", { mark: mark("working") })) });
    expect(held.stdout).toContain(`${THREAD}: action -> action\nMarked working; it reads as action for now.\n`);
  });

  test("a mark that already stood has no undo line", async () => {
    const same = await run([THREAD, "stalled"], { [GET]: read("stalled", { mark: mark("stalled") }), [POST]: written({ mark: mark("stalled"), archived: false }, lifecycle("stalled", { mark: mark("stalled") })) });
    expect(same.stdout).toBe(`${THREAD}: stalled -> stalled\n`);
  });

  test("--json posts once, without reading first, and prints the write whole", async () => {
    const write: InboxLifecycleWrite = { thread_id: THREAD, before: { mark: null, archived: false }, lifecycle: lifecycle("finished", { mark: mark("finished") }) };
    const done = await run([THREAD, "finished"], { [POST]: { body: write } }, { json: true });
    expect([done.code, done.calls.map((call) => call.method), JSON.parse(done.stdout)]).toEqual([0, ["POST"], write]);
  });
});

describe("plannotator inbox state: listing", () => {
  const item = (fields: Partial<InboxLifecycleListItem>): InboxLifecycleListItem => ({
    thread_id: THREAD,
    subject: "Release notes",
    thread_name: null,
    project: { id: PROJECT, name: "docs" },
    state: "stalled",
    moved_at: AT,
    last_at: AT,
    open: 0,
    ...fields,
  });
  const listing = (threads: InboxLifecycleListItem[]) => ({ now: AT, stall_hours: 48, counts: { action: 1, working: 2, stalled: threads.length, finished: 4, rejected: 0 }, threads });

  test("one tab-separated line per thread: state, id, moved, project, subject", async () => {
    const answer = listing([item({}), item({ thread_id: "msg_01BX5ZZKBKACTAV9WEVGEMMVRZ", subject: null, thread_name: "Landing\tcopy\nnotes", project: { id: PROJECT, name: "docs site" } })]);
    const done = await run(["--list", "stalled"], { "GET /api/inbox/lifecycle?state=stalled": { body: answer } });
    expect([done.code, done.stderr, done.calls.map((call) => call.path)]).toEqual([0, "", ["/api/inbox/lifecycle?state=stalled"]]);
    // A tab or newline inside a name never splits a line.
    expect(done.stdout).toBe(`stalled\t${THREAD}\t${AT}\tdocs\tRelease notes\nstalled\tmsg_01BX5ZZKBKACTAV9WEVGEMMVRZ\t${AT}\tdocs site\tLanding copy notes\n`);
  });

  test("states, project and limit become the route's query", async () => {
    const path = `/api/inbox/lifecycle?state=action,stalled&project=${PROJECT}&limit=5`;
    const done = await run(["--list", "action", "stalled", "--project", PROJECT, "--limit", "5"], { [`GET ${path}`]: { body: listing([]) } });
    expect([done.code, done.stdout, done.calls.map((call) => call.path)]).toEqual([0, "", [path]]);
    const all = await run(["--list"], { "GET /api/inbox/lifecycle": { body: listing([]) } });
    expect(all.calls.map((call) => call.path)).toEqual(["/api/inbox/lifecycle"]);
  });

  test("--json prints the route's answer, counts and all", async () => {
    const answer = listing([item({})]);
    const done = await run(["--list", "--json"], { "GET /api/inbox/lifecycle": { body: answer } }, { json: true });
    expect([done.code, JSON.parse(done.stdout)]).toEqual([0, answer]);
  });

  test("a project name is not a project id", async () => {
    const wrong = await run(["--list", "--project", "docs"], {});
    expect([wrong.code, wrong.calls.length, wrong.stderr]).toEqual([1, 0, "validation_error: docs is not a project id. Run 'plannotator inbox projects' for the ids (prj_…).\n"]);
  });
});

describe("plannotator inbox state: refusals", () => {
  test("a thread id that is not one is refused before any request", async () => {
    for (const argv of [["msg_x"], ["msg_x", "finished"], ["docs", "clear"]]) {
      const wrong = await run(argv, {});
      expect([wrong.code, wrong.calls.length, wrong.stderr.startsWith("validation_error:")]).toEqual([1, 0, true]);
    }
  });

  test("the Inbox's refusal reaches stderr as <code>: <message> with exit 1, and nothing prints on stdout", async () => {
    const missing = { status: 404, body: { code: "thread_not_found", error: "No thread msg_x." } };
    for (const argv of [[THREAD], [THREAD, "finished"]]) {
      const done = await run(argv, { [GET]: missing, [POST]: missing });
      expect([argv, done.code, done.stdout, done.stderr]).toEqual([argv, 1, "", "thread_not_found: No thread msg_x.\n"]);
    }
    const newer = await run([THREAD, "finished"], { [GET]: read("action"), [POST]: { status: 409, body: { code: "lifecycle_newer", error: "A newer Plannotator wrote lifecycle.json." } } });
    expect([newer.code, newer.stdout, newer.stderr]).toEqual([1, "", "lifecycle_newer: A newer Plannotator wrote lifecycle.json.\n"]);
    const mismatch = await run([THREAD, "working"], { [POST]: { status: 409, body: { code: "server_session_mismatch", error: "The Inbox restarted." } } }, { json: true });
    expect([mismatch.code, mismatch.stderr]).toEqual([1, "server_session_mismatch: The Inbox restarted.\n"]);
    const listed = await run(["--list"], { "GET /api/inbox/lifecycle": { status: 400, body: { code: "validation_error", error: "state: not a state." } } });
    expect([listed.code, listed.stdout, listed.stderr]).toEqual([1, "", "validation_error: state: not a state.\n"]);
  });

  test("a refused write does not read as done: a 200 that is no write is an error too", async () => {
    const odd = await run([THREAD, "finished"], { [GET]: read("action"), [POST]: { body: { ok: true } } });
    expect([odd.code, odd.stdout, odd.stderr.startsWith("unexpected_answer:")]).toEqual([1, "", true]);
  });

  test("an Inbox older than the command answers not_supported, for every form", async () => {
    // No lifecycle routes: its generic 404, with or without the code.
    for (const argv of [[THREAD], [THREAD, "finished"], ["--list"], [THREAD, "clear"]]) {
      const older = await run(argv, {});
      expect([argv, older.code, older.stdout, older.stderr.startsWith("not_supported:")]).toEqual([argv, 1, "", true]);
    }
    const bare = await run([THREAD], { [GET]: () => new Response("Not found", { status: 404 }) });
    expect([bare.code, bare.stderr.startsWith("not_supported:")]).toEqual([1, true]);
  });

  test("a stopped Inbox that cannot start exits 1; one that does not answer exits 1", async () => {
    const stopped = await runInboxStateCommand([THREAD], { json: false, ensureRunning: async () => Promise.reject(new Error("no")), out: () => {}, err: () => {} });
    expect(stopped).toBe(1);
    const dead = await run([THREAD], { [GET]: () => Promise.reject(new Error("connection refused")) as unknown as Response });
    expect([dead.code, dead.stderr]).toEqual([1, "Plannotator Inbox did not answer: connection refused\n"]);
  });
});
