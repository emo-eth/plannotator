/**
 * Fork GRO-545: a message that replaces another cloud agent's card (`supersedes`), with no `for_agent`, is for that
 * agent: the person's reply and their answer to the new card wake the agent whose card it replaced, not the sender.
 * An explicit `for_agent` wins; replacing the sender's own card changes nothing. Two agents paired through the real
 * routes, each with its own stub webhook; the person answers through the window's routes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { doorCleanups, doorWorld, until } from "../../tests/helpers/inbox-agent-door-world";

const cleanups = doorCleanups();
afterEach(() => cleanups.run());

const card = (prompt: string, ...choices: string[]) => [":::question", prompt, ...choices.map((c) => `- ${c}`), ":::"].join("\n");
const texts = (seen: Record<string, unknown>[]) => seen.map((body) => String(body.text));

async function world() {
  const w = await doorWorld(cleanups);
  const a = await w.pair("grok-bot", "Creatordex");
  const b = await w.pair("grok-bot", "Compass");
  const door = async (who: typeof a, args: Record<string, unknown>) => {
    const sent = await w.door(who.pairing.token, "send_message", { project: "ledger", ...args });
    expect(sent.error).toBeNull();
    return sent.result!.structuredContent as { thread_id: string; message_id: string };
  };
  /** A's card in A's thread, then `who` replaces it from inside that thread (`reply_to`). */
  const replaced = async (who: typeof a, extra: Record<string, unknown> = {}) => {
    const asked = await door(a, { subject: "Deck", body: card("Which creator deck?", "Deck one", "Deck two") });
    const old = (await w.thread(asked.thread_id)).messages.find((m) => m.id === asked.message_id)!.questions![0]!;
    const by = await door(who, { reply_to: asked.message_id, supersedes: [`${asked.message_id}/${old.key}`], body: card("Which deck now?", "Deck three", "Deck four"), ...extra });
    return { asked, by, next: (await w.thread(asked.thread_id)).messages.find((m) => m.id === by.message_id)! };
  };
  const reply = async (messageId: string, words: string, key: string, questions: { key: string; revision: number }[] = []) => {
    const answer = await w.call(`/api/inbox/messages/${messageId}/reply`, { words, idempotency_key: key, questions });
    expect(answer.status).toBe(200);
  };
  /**
   * Proof `who` was not woken by `words`: it writes, the person replies to that, and its wakes hold only that reply. A
   * pick the person sent in the thread is on its ledger, so the write names it in `applied` (the Inbox refuses a send
   * that leaves an approved pick out).
   */
  const notWokenBy = async (who: typeof a, threadId: string, words: string, key: string, applied: { pick: string; link: string }[] = []) => {
    const said = await w.door(who.pairing.token, "send_message", { reply_to: threadId, body: "Anything else?", ...(applied.length > 0 ? { applied } : {}) });
    expect(said.error).toBeNull();
    await reply(String(said.result!.structuredContent!.message_id), "Nothing else.", key);
    await until(() => texts(who.hook.seen).some((text) => text.includes("Nothing else.")));
    for (const text of texts(who.hook.seen)) expect(text).not.toContain(words);
  };
  return { w, a, b, door, replaced, reply, notWokenBy };
}

describe("supersedes another cloud agent's card", () => {
  test("the new message is for the replaced card's agent: read_thread says so, and a plain reply wakes it, not the sender", async () => {
    const { w, a, b, replaced, reply, notWokenBy } = await world();
    const { asked, by, next } = await replaced(b);
    expect(next.for_agent).toEqual({ host: "cloud-grok", session: a.agent.session, name: "Creatordex" });
    const read = (await w.door(b.pairing.token, "read_thread", { thread_id: asked.thread_id })).result!.content[0]!.text;
    expect(read).toContain(`replies go to "Creatordex" (${a.agent.session})`);

    await reply(by.message_id, "Use deck three.", "plain-1");
    await until(() => texts(a.hook.seen).some((text) => text.includes("Use deck three.")));
    await notWokenBy(b, asked.thread_id, "Use deck three.", "plain-barrier");
  });

  test("the answer to the new card wakes the replaced card's agent", async () => {
    const { w, a, b, replaced, reply, notWokenBy } = await world();
    const { asked, by, next } = await replaced(b);
    const q = next.questions![0]!;
    const picked = await w.call(`/api/inbox/messages/${by.message_id}/picks`, {
      questions: [{ key: q.key, revision: q.revision, answer: { v: 1, key: q.key, kind: "single", prompt: q.prompt, selected: ["Deck three"] } }],
    });
    expect(picked.status).toBe(200);
    await reply(by.message_id, "", "card-1", [{ key: q.key, revision: q.revision + 1 }]);
    await until(() => texts(a.hook.seen).some((text) => text.includes("Deck three")));
    await notWokenBy(b, asked.thread_id, "Deck three", "card-barrier", [{ pick: `${by.message_id}/${q.key}`, link: "https://example.com/proof/deck" }]);
  });

  test("an explicit for_agent wins: the sender names itself and the reply wakes it", async () => {
    const { a, b, replaced, reply, notWokenBy } = await world();
    const { asked, by, next } = await replaced(b, { for_agent: "Compass" });
    expect(next.for_agent).toEqual({ host: "cloud-grok", session: b.agent.session, name: "Compass" });
    await reply(by.message_id, "Compass takes it.", "explicit-1");
    await until(() => texts(b.hook.seen).some((text) => text.includes("Compass takes it.")));
    await notWokenBy(a, asked.thread_id, "Compass takes it.", "explicit-barrier");
  });

  test("replacing the sender's own card changes nothing: no for_agent, and the reply wakes the sender", async () => {
    const { a, b, replaced, reply, notWokenBy } = await world();
    const { asked, by, next } = await replaced(a);
    expect(next.for_agent).toBeUndefined();
    await reply(by.message_id, "Fine.", "own-1");
    await until(() => texts(a.hook.seen).some((text) => text.includes("Fine.")));
    await notWokenBy(b, asked.thread_id, "Fine.", "own-barrier");
  });
});
