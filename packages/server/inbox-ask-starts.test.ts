/**
 * Side on a thread whose session the Inbox started and that has stopped (GRO-702): an Inbox restart ends every Pi and
 * Oh My Pi session it runs, and before this Side stayed dimmed until the person replied. Now the read says a question
 * starts the session (`ask_starts`), and the question starts it through the thread's Restart, waits for its
 * connection, and is answered there. A session that does not come in time is refused with nothing saved. A connected
 * session that can't answer, and an agent that never answers Ask, are never started.
 *
 * The live sessions and the ask routes over a real store in a temp folder, called directly, as
 * inbox-ask-continued.test.ts does: no server, no Inbox process, no agent CLI. `starts` stands in for the launch
 * engine (inbox-launch.ts `askStartable` / `startForAsk`); its start is the session's first poll after a restart.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionBridge } from "@plannotator/ai/session-bridge";
import { runPullSessionBridgeClient } from "@plannotator/ai/session-bridge-pull-client";
import { INBOX_ASK_POLL_FIELD, inboxAskBridgeBase } from "@plannotator/shared/inbox/connection";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { InboxError } from "@plannotator/shared/inbox/schema";
import { createInboxAsk } from "./inbox-ask";
import type { InboxAskTimes } from "./inbox-ask-live";
import { createInboxLiveSessions } from "./inbox-sessions";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const BASE = "http://127.0.0.1:1";
const TOKEN = "test-token";
const SESSION = "ses-pi";

/**
 * A thread whose owner is `SESSION` of `host`. `startable`: what the launch engine says of it. `onStart`: what its
 * Restart does (by default nothing comes up).
 */
function world(options: { host?: string; startable?: boolean; onStart?: (poll: (body: Record<string, unknown>) => Promise<void>) => Promise<void> | void; times?: InboxAskTimes } = {}) {
  const host = options.host ?? "pi";
  const dir = mkdtempSync(join(tmpdir(), "plannotator-inbox-ask-starts-"));
  const store = InboxStore.open(dir);
  const live = createInboxLiveSessions({ store, serverSession: "s", resolveRoot: async (path) => path });
  const poll = async (body: Record<string, unknown>) => (await live.pollStarted(SESSION, host, body))();
  const starts: { thread: string; session: string }[] = [];
  const ask = createInboxAsk({
    store,
    serverSession: "s",
    readBody: async (req) => (await req.json()) as Record<string, unknown>,
    json: (body, status = 200) => Response.json(body, { status }),
    onChange: () => {},
    token: TOKEN,
    askerOf: (session, asker) => live.askerOf(session, asker),
    // As the Inbox wires them (inbox.ts).
    ended: (session) => store.hasWakingMessage(session) && !live.askerLive(session),
    connected: (session) => live.connectionOf(session) !== null,
    starts: {
      can: () => options.startable ?? true,
      start: async (thread, session) => {
        starts.push({ thread, session });
        await options.onStart?.(poll);
      },
    },
    times: { connectWaitMs: 2_000, ...options.times },
  });
  cleanups.push(() => {
    ask.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const project = store.ensureProject({ name: "creatordex", root: "/work/creatordex" });
  const thread = store.sendMessage({ project_id: project.id, author: { kind: "agent", host, session: SESSION, name: "Pi" }, body: "It picks the topic words and the place.", subject: "GRO-659", wakes: true }).message;
  const window = (path: string, body?: Record<string, unknown>) =>
    new Request(`${BASE}${path}`, { method: body ? "POST" : "GET", headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const route = (req: Request) => ask.route(req, new URL(req.url), "local");
  const askPath = `/api/inbox/threads/${thread.thread_id}/ask`;
  const read = async () => (await (await route(window(askPath)))!.json()) as { can_ask: boolean; ask_starts?: true; ask_reason?: string; conversation: { turns: { id: string; answer?: string }[] } | null };
  return { ask, poll, window, route, read, starts, askPath, threadId: thread.thread_id };
}

/** A session's Ask client at its own id's path, as Pi's extension runs it; returns its stop. */
function connect(ask: ReturnType<typeof createInboxAsk>, bridge: SessionBridge): () => Promise<void> {
  const stop = new AbortController();
  const client = runPullSessionBridgeClient({
    baseUrl: `${BASE}${inboxAskBridgeBase(SESSION)}`,
    token: TOKEN,
    bridge,
    signal: stop.signal,
    pollWaitMs: 100,
    fetch: (async (input: Request | string | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      return ask.hostRoute(req, new URL(req.url));
    }) as typeof fetch,
  });
  cleanups.push(() => stop.abort());
  return async () => {
    stop.abort();
    await client.catch(() => {});
  };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 500 && !check(); i++) await Bun.sleep(10);
};

test("a stopped session the Inbox started: Side is on, and the read says a question starts it", async () => {
  const { read } = world();
  const model = await read();
  expect(model).toMatchObject({ can_ask: true, ask_starts: true });
  expect(model).not.toHaveProperty("ask_reason");
});

test("a question starts the session through its Restart, waits for it to connect, and is answered there", async () => {
  // The Restart brings Pi up a moment later: its extension's first poll says it can answer.
  const { ask, window, route, read, starts, askPath } = world({ onStart: (poll) => void Bun.sleep(300).then(() => poll({ [INBOX_ASK_POLL_FIELD]: true })) });
  const asked = route(window(askPath, { turn_id: "turn-start-1", question: "How does it pick the place?" }));
  await until(() => ask.waits(SESSION));
  expect(ask.waits(SESSION)).toBe(true);
  expect(starts).toHaveLength(1);

  const heard: string[] = [];
  const stopClient = connect(ask, {
    host: "pi",
    modes: { turn: true, transient: false },
    status: () => "ready",
    ask(request, sink) {
      heard.push(request.text);
      sink.delta("From the request's own words.");
      sink.done("From the request's own words.");
    },
  });
  const claim = (await (await asked)!.json()) as { provider_id: string | null };
  expect(claim.provider_id).not.toBeNull();
  const made = (await (await ask.aiRoute(window("/api/ai/session", { providerId: claim.provider_id }), "/api/ai/session", "local"))!.json()) as { sessionId: string };
  await (await ask.aiRoute(window("/api/ai/query", { sessionId: made.sessionId, prompt: "How does it pick the place?" }), "/api/ai/query", "local"))!.text();
  expect(heard).toHaveLength(1);
  expect((await read()).conversation?.turns).toEqual([expect.objectContaining({ id: "turn-start-1", answer: "From the request's own words." })]);
  // Running now: the next read is the ordinary live one, and nothing starts it again.
  expect(await read()).not.toHaveProperty("ask_starts");
  await stopClient();
  expect(starts).toHaveLength(1);
});

test("a session that does not come up in time: the question is refused and nothing is saved", async () => {
  const { route, window, read, starts, askPath } = world({ times: { startWaitMs: 400 } });
  await expect(route(window(askPath, { turn_id: "turn-start-2", question: "Still there?" }))).rejects.toMatchObject({ code: "ask_no_live_path" });
  expect(starts).toHaveLength(1);
  expect((await read()).conversation).toBeNull();
});

test("a start already under way (a reply, another question) is waited for, not refused", async () => {
  const { ask, route, window, starts, askPath } = world({
    onStart: (poll) => {
      void Bun.sleep(200).then(() => poll({ [INBOX_ASK_POLL_FIELD]: true }));
      throw new InboxError("not_restarted", "This session is still running or already starting.");
    },
  });
  const asked = route(window(askPath, { turn_id: "turn-start-3", question: "Which events?" }));
  await until(() => ask.waits(SESSION));
  expect(ask.waits(SESSION)).toBe(true);
  expect(starts).toHaveLength(1);
  const stopClient = connect(ask, { host: "pi", modes: { turn: true, transient: false }, status: () => "ready", ask: (_request, sink) => sink.done("Coachella.") });
  expect(((await (await asked)!.json()) as { provider_id: string | null }).provider_id).not.toBeNull();
  await stopClient();
});

test("never started: a connected session that can't answer, one the engine can't start, an agent that never answers Ask", async () => {
  // Connected, its poll without `ask` (an older extension): restarting it under itself would be wrong.
  const older = world();
  await older.poll({});
  expect(await older.read()).toMatchObject({ can_ask: false, ask_reason: "agent_cannot_answer" });
  await expect(older.route(older.window(older.askPath, { turn_id: "turn-never-1", question: "?" }))).rejects.toMatchObject({ code: "ask_no_live_path" });
  expect(older.starts).toEqual([]);

  // Not one the launch engine starts (a terminal's session, or one still starting): as before.
  const terminal = world({ startable: false });
  expect(await terminal.read()).toMatchObject({ can_ask: false, ask_reason: "not_connected" });
  expect(terminal.starts).toEqual([]);

  // Codex never answers Ask, however it was started.
  const codex = world({ host: "codex" });
  expect(await codex.read()).toMatchObject({ can_ask: false });
  expect((await codex.read()).ask_starts).toBeUndefined();
  await expect(codex.route(codex.window(codex.askPath, { turn_id: "turn-never-2", question: "?" }))).rejects.toMatchObject({ code: "ask_no_live_path" });
  expect(codex.starts).toEqual([]);
});
