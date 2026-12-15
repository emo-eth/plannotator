/**
 * send_message's `for_agent` (fork GRO-527): a paired cloud agent names another paired cloud agent, and the person's
 * reply to that message and their answers to its card wake the named agent, not the sender. Two agents paired through
 * the real routes, each with its own stub webhook; the person answers through the window's routes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { doorCleanups, doorWorld, until } from "../../tests/helpers/inbox-agent-door-world";

const cleanups = doorCleanups();
afterEach(() => cleanups.run());

const CARD = ["Which runner?", "", ":::question", "Which runner for the nightly build?", "- ARM", "- x86", ":::"].join("\n");

async function twoAgents() {
  const w = await doorWorld(cleanups);
  const a = await w.pair("grok-bot", "Planner");
  const b = await w.pair("grok-bot", "Builder");
  const send = async (args: Record<string, unknown>) => {
    const sent = await w.door(a.pairing.token, "send_message", { project: "ledger", ...args });
    expect(sent.error).toBeNull();
    return sent.result!.structuredContent as { thread_id: string; message_id: string };
  };
  const reply = async (messageId: string, words: string, key: string, questions: { key: string; revision: number }[] = []) => {
    const answer = await w.call(`/api/inbox/messages/${messageId}/reply`, { words, idempotency_key: key, questions });
    expect(answer.status).toBe(200);
  };
  /**
   * Proof an agent was not woken by earlier words: it writes in the thread, the person replies to that, and its wakes
   * hold only that reply. A wrong wake either came before (it is in `seen`) or rides the same one (same thread, held
   * together), so no fixed wait is needed. A pick the person sent in the thread is on its ledger, so the agent's write
   * names it in `applied` (the Inbox refuses a send that leaves an approved pick out).
   */
  const notWokenBy = async (who: typeof a, threadId: string, words: string, key: string, applied: { pick: string; link: string }[] = []) => {
    const said = await w.door(who.pairing.token, "send_message", { reply_to: threadId, body: "Anything else?", ...(applied.length > 0 ? { applied } : {}) });
    expect(said.error).toBeNull();
    await reply(String(said.result!.structuredContent!.message_id), "Nothing else.", key);
    await until(() => texts(who.hook.seen).some((text) => text.includes("Nothing else.")));
    for (const text of texts(who.hook.seen)) expect(text).not.toContain(words);
  };
  return { w, a, b, send, reply, notWokenBy };
}

const texts = (seen: Record<string, unknown>[]) => seen.map((body) => String(body.text));

describe("for_agent", () => {
  test("the person's answer to the card wakes the agent it names, with the thread id and the answer; the sender is not woken", async () => {
    const { w, a, b, send, reply, notWokenBy } = await twoAgents();
    const asked = await send({ subject: "Runner", body: CARD, for_agent: "builder" });
    const message = (await w.thread(asked.thread_id)).messages.find((m) => m.id === asked.message_id)!;
    expect(message.for_agent).toEqual({ host: "cloud-grok", session: b.agent.session, name: "Builder" });
    const q = message.questions![0]!;
    const picked = await w.call(`/api/inbox/messages/${asked.message_id}/picks`, {
      questions: [{ key: q.key, revision: q.revision, answer: { v: 1, key: q.key, kind: "single", prompt: q.prompt, selected: ["x86"] } }],
    });
    expect(picked.status).toBe(200);
    await reply(asked.message_id, "", "card-1", [{ key: q.key, revision: q.revision + 1 }]);

    await until(() => b.hook.seen.length === 1);
    const woke = b.hook.seen[0]!;
    expect(woke.thread).toMatchObject({ id: asked.thread_id });
    expect(String(woke.text)).toContain(`Thread id: ${asked.thread_id}`);
    expect(String(woke.text)).toContain("x86");
    // The reply went where the message asked: addressed to the named agent.
    const sent = (await w.thread(asked.thread_id)).messages.at(-1)!;
    expect(sent.to).toEqual({ host: "cloud-grok", session: b.agent.session });
    await notWokenBy(a, asked.thread_id, "x86", "card-barrier", [{ pick: `${asked.message_id}/${q.key}`, link: "https://example.com/proof/runner" }]);
  });

  test("a plain reply wakes the named agent; read_thread shows the field to both agents", async () => {
    const { w, a, b, send, reply, notWokenBy } = await twoAgents();
    const asked = await send({ subject: "Deploy", body: "Ready to deploy the API.", for_agent: b.agent.session });
    const readBy = async (token: string) => (await w.door(token, "read_thread", { thread_id: asked.thread_id })).result!.content[0]!.text;
    expect(await readBy(a.pairing.token)).toContain(`replies go to "Builder" (${b.agent.session})`);
    expect(await readBy(b.pairing.token)).toContain("replies go to you");

    await reply(asked.message_id, "Go ahead.", "plain-1");
    await until(() => b.hook.seen.length === 1);
    expect(texts(b.hook.seen)[0]).toContain("Go ahead.");
    await notWokenBy(a, asked.thread_id, "Go ahead.", "plain-barrier");
  });

  test("without the field the sender is woken, as before", async () => {
    const { b, a, send, reply, notWokenBy } = await twoAgents();
    const asked = await send({ subject: "Deploy", body: "Ready to deploy the API." });
    await reply(asked.message_id, "Go ahead.", "plain-2");
    await until(() => a.hook.seen.length === 1);
    expect(texts(a.hook.seen)[0]).toContain("Go ahead.");
    await notWokenBy(b, asked.thread_id, "Go ahead.", "default-barrier");
  });

  test("a name no paired agent has is refused with agent_not_paired, and nothing is posted", async () => {
    const { w, a } = await twoAgents();
    const before = (await w.call("/api/inbox/threads")).json;
    const refused = await w.door(a.pairing.token, "send_message", { project: "ledger", subject: "Nope", body: "Who takes this?", for_agent: "Nobody" });
    expect(refused.error).toStartWith("agent_not_paired:");
    expect(refused.error).toContain('"Planner", "Builder"');
    expect((await w.call("/api/inbox/threads")).json).toEqual(before);
  });

  test("two paired agents with one name are refused with agent_ambiguous; the id still names one", async () => {
    const { w, a } = await twoAgents();
    const twin = await w.pair("grok-bot", "builder ");
    const refused = await w.door(a.pairing.token, "send_message", { project: "ledger", subject: "Twins", body: "Which one?", for_agent: "Builder" });
    expect(refused.error).toStartWith("agent_ambiguous:");
    const byId = await w.door(a.pairing.token, "send_message", { project: "ledger", subject: "Twins", body: "This one.", for_agent: twin.agent.session });
    expect(byId.error).toBeNull();
  });
});
