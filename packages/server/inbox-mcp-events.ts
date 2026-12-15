/**
 * MCP Events (SEP-3415, extension `io.modelcontextprotocol/events`; fork GRO-327): an agent's harness subscribes to
 * the person's replies to its session and starts a turn when one comes, with no Inbox-specific long poll.
 *
 * One event type, `inbox.reply`: a person's message that goes to the subscribed session (`InboxStore.recipientOf`:
 * the session the message is addressed to, `for_agent` included, else the agent whose message it answers). Card
 * answers ride the reply the person's Send writes, so they arrive in the same event. One event per reply: only a
 * message's first line in the log is an event, and `eventId` is the reply's message id.
 *
 * Delivery: `poll` (`events/poll`) and `push` (`events/stream`). No webhook: /mcp has no authenticated principal,
 * which the extension requires for `events/subscribe`. The cursor is the store's log position (`InboxStore.cursor`),
 * so a client resumes after a disconnect or an Inbox restart.
 */

import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { InboxLine, InboxMessage } from "@plannotator/core/inbox-types";
import type { InboxStore } from "@plannotator/shared/inbox/store";

export const INBOX_EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const INBOX_REPLY_EVENT = "inbox.reply";
export const INBOX_EVENTS_SUBSCRIPTION_META_KEY = "io.modelcontextprotocol/subscriptionId";
/** Heartbeat bounds (ms). The client suggests; the server clamps. */
export const INBOX_EVENTS_HEARTBEAT_MS = 30_000;
const HEARTBEAT_MIN_MS = 1_000;
const HEARTBEAT_MAX_MS = 60_000;
const POLL_MAX_EVENTS = 100;
const NEXT_POLL_MS = 5_000;

/** SEP-3415 error codes. */
const NOT_FOUND = -32023;
const INVALID_PARAMS = -32602;

const SUBSCRIPTION_ARGUMENTS = z
  .object({
    agent_session: z.string().min(1).max(512),
    thread_id: z.string().min(1).max(256).optional(),
  })
  .strict();
type SubscriptionArguments = z.infer<typeof SUBSCRIPTION_ARGUMENTS>;

const SUBSCRIPTION_PARAMS = {
  name: z.string(),
  arguments: z.unknown().optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
};

export interface InboxReplyAnswer {
  key: string;
  prompt: string;
  selected: string[];
  other?: string;
  text?: string;
  note?: string;
}

export interface InboxReplyEventData {
  thread_id: string;
  message_id: string;
  /** The agent message this reply answers; null for a new message to the session. */
  reply_to: string | null;
  /** The reply's text as the agent reads it (read_thread's body): the person's words and any answers the Send added. */
  text: string;
  /** The question cards this reply sent, each with the person's answer. Empty when it answered none. */
  answers: InboxReplyAnswer[];
  /** The session the reply goes to (the subscription's `agent_session`). */
  agent_session: string;
}

export interface InboxEventOccurrence {
  eventId: string;
  name: typeof INBOX_REPLY_EVENT;
  timestamp: string;
  data: InboxReplyEventData;
  cursor?: string;
}

export const INBOX_REPLY_EVENT_DESCRIPTOR = {
  name: INBOX_REPLY_EVENT,
  description: "Fires once when the person replies to, or answers a question card in, a message whose replies go to agent_session.",
  delivery: ["push", "poll"],
  inputSchema: {
    type: "object",
    properties: {
      agent_session: { type: "string", description: "The session whose replies to deliver: the agent_session it sends with." },
      thread_id: { type: "string", description: "Only replies in this thread." },
    },
    required: ["agent_session"],
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      thread_id: { type: "string" },
      message_id: { type: "string" },
      reply_to: { type: ["string", "null"] },
      text: { type: "string" },
      answers: {
        type: "array",
        items: {
          type: "object",
          properties: {
            key: { type: "string" },
            prompt: { type: "string" },
            selected: { type: "array", items: { type: "string" } },
            other: { type: "string" },
            text: { type: "string" },
            note: { type: "string" },
          },
          required: ["key", "prompt", "selected"],
        },
      },
      agent_session: { type: "string" },
    },
    required: ["thread_id", "message_id", "reply_to", "text", "answers", "agent_session"],
  },
} as const;

/** The reply event for `session`, or null when `message` is not the person's reply to that session. */
export function inboxReplyEventOf(store: InboxStore, message: InboxMessage, filter: SubscriptionArguments): InboxEventOccurrence | null {
  if (filter.thread_id && message.thread_id !== filter.thread_id) return null;
  if (store.recipientOf(message)?.session !== filter.agent_session) return null;
  const answers = message.reply_to
    ? store
        .questionsOf(message.reply_to)
        .filter((q) => q.sent_reply_id === message.id && q.answer)
        .map(({ answer }) => ({
          key: answer!.key,
          prompt: answer!.prompt,
          selected: answer!.selected,
          ...(answer!.other ? { other: answer!.other } : {}),
          ...(answer!.text ? { text: answer!.text } : {}),
          ...(answer!.note ? { note: answer!.note } : {}),
        }))
    : [];
  return {
    eventId: message.id,
    name: INBOX_REPLY_EVENT,
    timestamp: message.created_at,
    data: { thread_id: message.thread_id, message_id: message.id, reply_to: message.reply_to, text: message.body, answers, agent_session: filter.agent_session },
  };
}

function parseCursor(cursor: string | null | undefined): number | null {
  if (cursor === null || cursor === undefined) return null;
  if (!/^\d{1,15}$/.test(cursor)) throw new ProtocolError(INVALID_PARAMS, "cursor: not a cursor this Inbox gave.");
  return Number(cursor);
}

function subscription(params: { name: string; arguments?: unknown }): SubscriptionArguments {
  if (params.name !== INBOX_REPLY_EVENT) throw new ProtocolError(NOT_FOUND, `No event ${JSON.stringify(params.name)}.`, { kind: "event" });
  const parsed = SUBSCRIPTION_ARGUMENTS.safeParse(params.arguments ?? {});
  if (!parsed.success) throw new ProtocolError(INVALID_PARAMS, `arguments: ${parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"} ${i.message}`).join("; ")}`);
  return parsed.data;
}

/**
 * The replies written after `from` and at or before `head` (log positions), oldest first. A cursor ahead of the log
 * (an Inbox whose data folder was replaced) or older than `maxAgeMs` allows reads as a gap: `truncated`.
 */
function replay(store: InboxStore, filter: SubscriptionArguments, from: number, head: number, maxAgeMs: number | undefined, now: number) {
  if (from > head) return { events: [] as (InboxEventOccurrence & { seq: number })[], truncated: true };
  const floor = maxAgeMs === undefined ? null : now - maxAgeMs;
  const events: (InboxEventOccurrence & { seq: number })[] = [];
  let truncated = false;
  for (const line of store.changesSince(from)) {
    const message = line.kind === "message" ? line.record : null;
    if (!message) continue;
    const seq = store.messageCursor(message.id);
    if (seq === null || seq <= from || seq > head) continue;
    const event = inboxReplyEventOf(store, message, filter);
    if (!event) continue;
    if (floor !== null && Date.parse(event.timestamp) < floor) {
      truncated = true;
      continue;
    }
    events.push({ ...event, seq });
  }
  return { events: events.sort((a, b) => a.seq - b.seq), truncated };
}

export function registerInboxEvents(server: McpServer, store: InboxStore, now: () => number = Date.now): void {
  const protocol = server.server;

  protocol.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).passthrough().optional() }, async () => ({
    resultType: "complete",
    events: [INBOX_REPLY_EVENT_DESCRIPTOR],
  }));

  protocol.setRequestHandler(
    "events/poll",
    { params: z.object({ ...SUBSCRIPTION_PARAMS, maxEvents: z.number().int().positive().optional() }).passthrough() },
    async (params) => {
      const filter = subscription(params);
      const from = parseCursor(params.cursor);
      const head = store.cursor();
      if (from === null) return { resultType: "complete", events: [], cursor: String(head), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
      const { events, truncated } = replay(store, filter, from, head, params.maxAgeMs, now());
      const cap = Math.min(params.maxEvents ?? POLL_MAX_EVENTS, POLL_MAX_EVENTS);
      const batch = events.slice(0, cap);
      const hasMore = events.length > cap;
      // A partial batch ends at its last event; otherwise at the log's head, so quiet stretches advance the cursor.
      const cursor = String(hasMore ? batch.at(-1)!.seq : head);
      return { resultType: "complete", events: batch.map(({ seq: _seq, ...event }) => event), cursor, truncated, hasMore, nextPollMs: NEXT_POLL_MS };
    },
  );

  protocol.setRequestHandler("events/stream", { params: z.object({ ...SUBSCRIPTION_PARAMS, heartbeatMs: z.number().int().positive().optional() }).passthrough() }, async (params, ctx) => {
    const filter = subscription(params);
    const from = parseCursor(params.cursor);
    const meta = { [INBOX_EVENTS_SUBSCRIPTION_META_KEY]: ctx.mcpReq.id };
    const heartbeatMs = Math.min(HEARTBEAT_MAX_MS, Math.max(HEARTBEAT_MIN_MS, params.heartbeatMs ?? INBOX_EVENTS_HEARTBEAT_MS));
    const signal = ctx.mcpReq.signal;
    // The replay ends at `head`; lines written after it wait here while the replay is sent, so nothing falls between
    // the replay and the live feed, and nothing is sent twice.
    const queued: InboxLine[] = [];
    let live = false;
    const head = store.cursor();
    let position = head;
    let chain: Promise<void> = Promise.resolve();
    const send = (method: string, body: Record<string, unknown>) => {
      chain = chain.then(() => (signal.aborted ? undefined : ctx.mcpReq.notify({ method, params: { ...body, _meta: meta } }))).catch(() => {});
      return chain;
    };
    const deliver = (line: InboxLine) => {
      position = Math.max(position, line.seq);
      // Only a message's first line is an event (its log position is the message's own): an edit or a delivery mark is not.
      const message = line.kind === "message" && store.messageCursor(line.id) === line.seq ? line.record : null;
      const event = message ? inboxReplyEventOf(store, message, filter) : null;
      if (event) void send("notifications/events/event", { ...event, cursor: String(line.seq) });
    };
    const unsubscribe = store.subscribe((line) => (live ? deliver(line) : queued.push(line)));
    try {
      const backlog = from === null ? { events: [], truncated: false } : replay(store, filter, from, head, params.maxAgeMs, now());
      // The confirmation's cursor is where the subscription starts: the client's own when it resumes, else now.
      await send("notifications/events/active", { cursor: String(from === null || backlog.truncated ? head : from), truncated: backlog.truncated, heartbeatMs });
      for (const { seq, ...event } of backlog.events) await send("notifications/events/event", { ...event, cursor: String(seq) });
      live = true;
      for (const line of queued.splice(0)) deliver(line);
      const ended = Promise.withResolvers<void>();
      signal.addEventListener("abort", () => ended.resolve(), { once: true });
      if (signal.aborted) ended.resolve();
      const beat = setInterval(() => void send("notifications/events/heartbeat", { cursor: String(Math.max(position, store.cursor())) }), heartbeatMs);
      await ended.promise;
      clearInterval(beat);
    } finally {
      unsubscribe();
    }
    return { resultType: "complete", _meta: meta };
  });
}
