/**
 * Ranch's Wrangler as the Inbox sees it (`--wrangler`, packages/server/inbox-wrangler.ts). It outlives the Inbox. It writes
 * a record for each id before it sends, answers a known id from that record, and never sends one id twice.
 */
import type { Dice, Kernel } from "./kernel";

type State = "attempted" | "unknown" | "refused";
type Receiver = { name: string; session: string; host: string };

export class Wrangler {
  /** The sessions that it once refused to wake, or could not say about: their replies may stay unsent, if the person is told. */
  readonly troubled = new Set<string>();
  private readonly records = new Map<string, { input: string; state: State; done: Promise<void> }>();
  private readonly lists: Dice;

  constructor(private readonly kernel: Kernel, private readonly agents: readonly Receiver[], private readonly wake: (session: string, text: string) => void) {
    this.lists = kernel.stream("wrangler/workers");
  }

  async answer(op: string, body: string): Promise<Response> {
    const { kernel } = this;
    const input = JSON.parse(body) as { id: string; session: string; text: string };
    if (/Answer |Report |xai-/.test(body)) kernel.problem("words-leaked", `Wrangler was sent ${body.slice(0, 200)}`);
    if (op === "workers") {
      const listed = this.agents.filter((one) => one.host === "pi" && (kernel.calm || this.lists.chance(0.85))).map((one) => (
        { kind: "worker", session: `pi:${one.session}`, pane: `w1:${one.name}`, ticket: "t1", state: !kernel.calm && this.lists.chance(0.3) ? "working" : "idle" }));
      kernel.note("wrangler", "lists", listed.map((one) => `${one.pane} ${one.state}`).join(", ") || "nobody");
      return Response.json(listed);
    }
    const said = () => {
      const record = this.records.get(input.id);
      return record ? { id: input.id, state: record.state } : null;
    };
    if (op === "external_receipt") return Response.json(said());
    const known = this.records.get(input.id);
    if (known && known.input !== body) return Response.json({ error: "conflict" }, { status: 409 });
    if (!known) {
      const dice = kernel.stream(`wrangler/${input.id}`);
      if (!kernel.calm && dice.chance(0.05)) return Response.json({ error: "unavailable" }, { status: 503 });
      const session = input.session.replace(/^pi:/, "");
      const state: State = kernel.calm ? "attempted" : dice.pick(["attempted", "attempted", "attempted", "attempted", "unknown", "refused"]);
      const arrives = state === "attempted" || (state === "unknown" && dice.chance(0.5));
      // A record that is not finished yet reads as unknown, as Wrangler's own does.
      const record = { input: body, state: "unknown" as State, done: Promise.resolve() };
      this.records.set(input.id, record);
      record.done = kernel.sleep(dice.between(5, 3000)).then(() => {
        record.state = state;
        kernel.note("wrangler", state, `${input.id}${arrives ? "" : ", not sent"}`);
        if (state !== "attempted") this.troubled.add(session);
        if (arrives) this.wake(session, input.text);
      });
    }
    await this.records.get(input.id)!.done;
    return Response.json(said());
  }
}
