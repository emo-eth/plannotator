# sim

Runs the real Inbox server on a simulated Mac. A seed decides everything that is left to chance: timing, ids, the order things happen in, and which faults strike and when. The same seed always gives the same history, so any failure can be replayed.

It never touches a live Inbox, the network or your files. It follows the simulation in [emo-eth/saddle](https://github.com/emo-eth/saddle/pull/197) and was built for [GRO-1135](https://linear.app/emo-eth/issue/GRO-1135).

## Use it

```sh
just sim                              # 2,000 seeds
just sim --count 15000                # more seeds
just sim --minutes 30                 # sweep for this long
just sim --faults crash,disk_full     # a sweep with only these faults (or: none, all)
just sim --seed 24                    # run one seed, print its history, shrink its failures
just sim --seed 24 --faults crash     # the same seed with only this fault
just sim --wrangler                   # with `inboxWrangler` on, against a fake Wrangler; also with --seed
just sim --replay sim/traces/seed-24.jsonl   # run a trace again and compare it byte for byte
just test-sim                         # tests of the simulator itself
```

Without `just`: `bun sim/runner.ts` takes the same flags. `--help` lists them all.

A sweep prints each broken rule, how many seeds broke it, and a command that replays the first one with only what it needs. `FAIL` makes the command exit 1. `KNOWN` is a recorded bug that is not fixed here; its reason is printed with it. Exit 2 means that the harness itself failed, or that a run was not deterministic.

Every pull request runs 400 fixed seeds, and 200 with `--wrangler` (`.github/workflows/sim.yml`).

## Traces

Every run writes `sim/traces/seed-<n>.jsonl`. The first line says how to run it again: the seed, the faults, the operations and the exact strikes. Each line after it is one row of the history: when (ms), who, what, detail. A shrunk failure is in `seed-<n>.<rule>.jsonl`, with only the operations and strikes it needs, and ends at the failure.

A seed or a trace means the same thing only for the same code. After a change to the server or the simulator it may give another history; `--replay` then shows the first line that differs and says that the code has changed.

## Who plays

- Two local agents, over `/mcp`, with the bridge's long poll.
- Two paired cloud agents, through the agent door, each with a webhook.
- The person, with one window on the event stream: answers cards, replies, moves threads, sets Priority, archives.

Everyone tries again until an answer arrives, with the same idempotency key, as the real clients do.

With `--wrangler` the two local agents are Pi sessions, which claim a reply on the disk before they take it, and a fake Wrangler wakes them and the cloud agents with a pointer. It lists a session or not, says idle or working, and may refuse a wake or not know whether it went. Its socket has the faults of the webhook.

## Faults

| Name | What happens |
| --- | --- |
| `crash` | the Inbox dies in a disk write, which may stay cut in the middle, or around a webhook post; it starts again a moment later |
| `duplicate` | a request with an idempotency key arrives twice |
| `reorder` | a request is late, so others overtake it |
| `disconnect` | a request or its answer is lost, or the client goes away in the middle |
| `sse_drop` | the event stream breaks, also in the middle of an event |
| `disk_slow` | a write takes up to 4 s |
| `disk_full` | a write fails with `ENOSPC`, perhaps after some of its bytes, and may keep failing for up to 3 s |
| `webhook_down` | a wake cannot connect, gets a 503, or gets its answer too late |

## Rules

Checked after every step that changed the store or the disk:

| Name | Breaks when |
| --- | --- |
| `message-lost` | a message that was acknowledged is gone or in another thread |
| `message-doubled` | one idempotency key made two messages |
| `card-lost` | a card is gone, or reads as replaced or answered by something that did not do it, or a send is answered as sent without its card or without replacing the old one |
| `thread-split` | a thread's messages and cards are not all in one project |
| `move-lost` | a thread is not in the project that it was moved to |
| `priority-moved` | Priority changes while nobody changes it |
| `reload` | an Inbox that starts on the same files holds other records, or a restart loses one |
| `answer-doubled` | an agent is handed a reply that it already acknowledged |
| `stream-gap` | the window gets a line twice or out of order, or at the end lacks one |
| `server-error` | a 5xx, a failed start or an uncaught error that no disk fault explains |
| `refused` | an operation is refused for a reason that its caller did not cause |

Checked at the end, after the faults have stopped:

| Name | Breaks when |
| --- | --- |
| `answer-lost` | a reply has not reached the agent that it is for |
| `answer-misrouted` | a reply went to another agent |
| `words-leaked` | with `--wrangler`: Wrangler was sent somebody's words or a key (checked at each request) |
| `pointer-unreadable` | with `--wrangler`: an agent was pointed at a message that read_thread does not show (checked at each wake) |
| `stuck` | an operation never ended, or the Inbox does not serve |

A wake that a crash interrupted may stay `uncertain`: the Inbox cannot know whether it arrived, says so to the person and does not send it again. That is not a failure.

## How it works

No runtime code knows about the simulation. `machine.ts` bundles the real server once and evaluates it with simulated versions of what reaches the machine: `node:fs`, `node:crypto`, `Date`, timers, `Math.random`, `fetch`, `Bun.serve`, `process` and others. Each start evaluates it again, so module state is fresh, as in a new process. Using something that is not simulated stops the run with an error that names it.

| File | What it holds |
| --- | --- |
| `kernel.ts` | the clock, the event queue, the dice, the faults and the history |
| `disk.ts` | the file system in memory |
| `machine.ts` | one simulated process |
| `world.ts` | the Inbox, its supervisor and the network; where faults strike |
| `inbox.ts` | the clients, the operations and the rules |
| `wrangler.ts` | the fake Wrangler |
| `runner.ts` | sweeps, replays, traces, shrinking |

**Not simulated:** power loss (a crash keeps everything that was written), linked machines, attachments, side agents, swarms and phones.

## Change it

- Take every random choice from `kernel.stream(name)`, with a name of its own, so that other choices stay as they are.
- Write a rule as something that a user of the Inbox would notice, and call `kernel.problem(rule, detail)` when it breaks.
- Plant a bug and see the rule catch it. A rule that has never failed proves nothing.
- A bug that is not fixed at once goes in `KNOWN` in `inbox.ts`, under a rule name of its own, with its ticket. Remove it with the fix.
