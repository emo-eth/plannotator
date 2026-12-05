/**
 * GRO-344 (fork): a Pi or Oh My Pi shell becomes an Inbox agent only when the person opted in. Oh My Pi sets
 * PI_SESSION_ID in every bash call whether or not Plannotator's Pi extension is loaded, so that variable alone
 * must never file a `plannotator inbox call` or `plannotator card` as a Pi session. The extension exports
 * PLANNOTATOR_SESSION_PROJECT (`pi:<session>:<folder>`) only where its Inbox tool is on; that is the opt-in.
 */
import { expect, test } from "bun:test";
import { inboxCallerOf } from "./inbox-call-command";
import { inboxHostSessionFromEnv, piInboxOptedIn } from "./inbox-mcp-shim";

const SESSION = "01a24811-aef1-7673-8086-d6d5736e0661";
const PI = { host: "pi", session: SESSION, name: "Pi" };
const caller = (flag: string | null, env: Record<string, string>) => {
  const answer = inboxCallerOf(flag, env);
  return answer.ok === true ? answer.caller : answer.code;
};

test("a bare PI_SESSION_ID (Oh My Pi without the Inbox tool) names no session", () => {
  expect(inboxHostSessionFromEnv({ PI_SESSION_ID: SESSION })).toBeNull();
  expect(inboxHostSessionFromEnv({ PI_SESSION_ID: SESSION, OMPCODE: "1" })).toBeNull();
  expect(piInboxOptedIn({ PI_SESSION_ID: SESSION }, SESSION)).toBe(false);
});

test("the extension's project variable for the same session is the opt-in", () => {
  const env = { PI_SESSION_ID: SESSION, PLANNOTATOR_SESSION_PROJECT: `pi:${SESSION}:/work/repo` };
  expect(inboxHostSessionFromEnv(env)).toEqual(PI);
  expect(caller(null, { ...env, OMPCODE: "1" })).toEqual(PI);
});

test("a project variable for another session, another host or malformed is no opt-in", () => {
  for (const value of [`pi:01a1c38f-ec78-727f-beea-3247a55405e0:/work`, `claude-code:${SESSION}:/work`, `pi:${SESSION}:relative`, "garbage"]) {
    expect(inboxHostSessionFromEnv({ PI_SESSION_ID: SESSION, PLANNOTATOR_SESSION_PROJECT: value })).toBeNull();
  }
});

test("an Oh My Pi shell without opt-in posts as a sessionless Oh My Pi script, never as a Pi agent", () => {
  // No session: the Inbox lists no agent for it; the message still says who wrote it.
  expect(caller(null, { PI_SESSION_ID: SESSION, OMPCODE: "1" })).toBeNull();
  // --session pi:<id> stays an explicit, deliberate choice.
  expect(caller(`pi:${SESSION}`, { PI_SESSION_ID: SESSION, OMPCODE: "1" })).toEqual(PI);
});
