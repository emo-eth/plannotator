# Inbox MCP Events: `inbox.reply`

What it does: the Inbox's MCP server tells a subscribed client when the person replies to that client's session, so the client's harness can start a turn. It follows MCP Events (SEP-3415, extension id `io.modelcontextprotocol/events`): https://modelcontextprotocol.io/seps/3415-events-extension. Fork change GRO-327 (https://linear.app/emo-eth/issue/GRO-327). The pit listener is GRO-570.

The server only delivers the event. The client (the harness) decides to start a turn.

## Glossary

- Subscription: one `(name, arguments)` pair that a client listens to.
- Cursor: an opaque string. Save it and send it back to resume. Today it is the Inbox's event log position as a decimal string. Do not parse it.
- Session: the `agent_session` value an agent sends with `send_message`.

## Where

- HTTP: `POST http://127.0.0.1:<port>/mcp` (loopback only, no token). The port is in `<data dir>/inbox/inbox.json`.
- stdio: `plannotator inbox mcp`. The shim streams `events/stream` notifications to stdout as they arrive, and a `notifications/cancelled` with the stream's request id ends it.

Capability, in the `initialize` result (and `server/discover` on 2026-07-28 clients):

```json
{ "capabilities": { "tools": {}, "extensions": { "io.modelcontextprotocol/events": {} } } }
```

## Event type

`events/list` returns one event type:

| Field | Value |
| - | - |
| `name` | `inbox.reply` |
| `delivery` | `["push", "poll"]` (no webhook: `/mcp` has no authenticated principal, which webhook requires) |
| `inputSchema` | `{ agent_session: string (required), thread_id?: string }`, no other fields |

### When it fires

Once for each message the person writes whose recipient is `agent_session`. The recipient is:

1. the message's `to` (a reply that `for_agent` routes, PR #16, or a reply sent to another session), else
2. the author of the agent message it answers.

So a reply to a message sent with `for_agent: "Builder"` fires on Builder's subscription only, never on the sender's.

The event fires when the person's Send writes the reply: a typed reply, question card answers sent with Send and action items. Card answers come in the same event as the reply that sent them. These do not fire an event: a retried Send (same idempotency key), a read, a delivery mark, an edit of the message, the agent's own messages, and messages to other sessions.

### Payload (`data`)

```json
{
  "thread_id": "msg_01...",
  "message_id": "msg_01...",
  "reply_to": "msg_01...",
  "text": "Use x86.\n\n**Answers**...",
  "answers": [{ "key": "q1", "prompt": "Which runner?", "selected": ["x86"], "other": "...", "text": "...", "note": "..." }],
  "agent_session": "ses-pi"
}
```

- `text`: the reply as `read_thread` shows it to the agent (the person's words plus the answer lines the Send added).
- `answers`: the cards this reply sent. `other`, `text` and `note` are present only when set. Empty when it answered no card.
- `reply_to`: the agent message it answers; `null` for a new message from the person.

The occurrence is `{ eventId, name: "inbox.reply", timestamp, data, cursor }`. `eventId` is the reply's `message_id`: deduplicate on it. `timestamp` is the reply's `created_at`. The payload is the person's text, but treat it as untrusted input as the spec says.

## Push: `events/stream`

```json
{ "jsonrpc": "2.0", "id": 7, "method": "events/stream",
  "params": { "name": "inbox.reply", "arguments": { "agent_session": "ses-pi" }, "cursor": null, "heartbeatMs": 30000 } }
```

Server messages, each with `params._meta["io.modelcontextprotocol/subscriptionId"] = 7`:

1. `notifications/events/active` `{ cursor, truncated, heartbeatMs }`, first.
2. `notifications/events/event` `{ eventId, name, timestamp, data, cursor }` for each reply. With a non-null `cursor` in the request, the replies written after it come first (replay), then live ones.
3. `notifications/events/heartbeat` `{ cursor }` every `heartbeatMs` (default 30 s, clamped to 1 to 60 s).

Over HTTP the response is an SSE stream; abort the request to end it. Over stdio, send `notifications/cancelled { requestId: 7 }`. Save the latest `cursor` from any of these messages. To reconnect, send the same request with the saved cursor. Optional `maxAgeMs` drops replayed replies older than that and sets `truncated: true`.

## Poll: `events/poll`

```json
{ "method": "events/poll", "params": { "name": "inbox.reply", "arguments": { "agent_session": "ses-pi" }, "cursor": null, "maxEvents": 50 } }
```

Result: `{ resultType: "complete", events, cursor, truncated, hasMore, nextPollMs: 5000 }`. A `null` cursor starts now and returns no events. Poll again at once when `hasMore` is true. At most 100 events per poll.

## Errors

| Case | Code |
| - | - |
| Unknown event name | `-32023` NotFound, `data: { kind: "event" }` |
| Bad `arguments` (missing `agent_session`, unknown field) | `-32602` |
| Cursor that this Inbox did not give | `-32602` |
| A cursor ahead of the Inbox's log (data folder replaced) | no error: `truncated: true`, cursor reset to now |

## Limits

- Anyone on this computer who can reach `/mcp` can subscribe to any session's replies. This is the same trust as the existing tools (`read_thread` reads any thread).
- The client must start the turn. The Inbox does not track whether a turn started, and an event does not mark the reply as delivered. The existing bridge wake and cloud wake still run.
