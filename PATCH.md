# Fork changes in emo-eth/plannotator

This file lists every deliberate change the fork `emo-eth/plannotator` makes to upstream `backnotprop/plannotator` (the PatchMD convention). Each entry has its current diff in `.patches/<id>.patch`, made against the upstream release this branch is on.

Upstream base: release tag `v0.29.18` (`6b9783c57d9175f8db539a8486814ddce46e430e`), merged with a normal merge commit by https://github.com/emo-eth/plannotator/pull/2 (GRO-283).

Build name: the fork's version string is set only at build time, `--define __CLI_VERSION__="<upstream version>-gro244r<N>"`. No commit stores it.

## gro-244-priority-levels: Priority levels P0 to P3, the person's order, agent levels, drag to reorder
- status: active. Merged into fork `main` by https://github.com/emo-eth/plannotator/pull/1 (merge commit `c7f645e`, 2026-12-02). Ticket: https://linear.app/emo-eth/issue/GRO-244/add-granular-priority-rankings-to-plannotator-inbox-local-fork
- intent: In the Inbox's Priority group, each thread has a level (P0 Urgent, P1 High, P2 Normal, P3 Low) and the person's own order. An agent can give a new Priority thread a first level. The person can drag a Priority row to a new place.
- rationale: Upstream Priority is one flat mark. James asked for levels and a manual order (2026-12-01), and for agents to suggest a first level without overriding his choices.
- behaviour:
  - `inbox/priority.json` becomes `{ v: 2, threads: [{ thread_id, at, level }], off: [...] }`. The array order is the person's order. A v1 file loads with every thread at P1.
  - `POST /api/inbox/threads/:id/priority` also takes `level` (0 to 3) and `place` (before or after another thread). The row's `priority` carries `level` and `rank`.
  - The row menu and the thread's menu get "Priority level" (after "Add to Priority") and Move up / Move down. The row shows a P chip.
  - `send_message`'s `priority` takes 0 to 3 as well as `true` / `false`. A level applies only when the thread is not in Priority yet.
  - Drag a Priority row onto the top or bottom 20% of another Priority row to place it before or after that row (same `place` write, toast and Undo).
  - New linked mark `priority-levels` in `INBOX_LINKED_MARKS`. A far send to a linked Inbox without it sends `true`.
- scope: `packages/shared/inbox/priority.ts`, `packages/shared/inbox/store.ts`, `packages/server/inbox-priority.ts`, `packages/server/inbox-mcp-priority.ts`, `packages/server/inbox-mcp.ts`, `packages/server/inbox-mcp-far-reply.ts`, `packages/server/inbox.ts`, `packages/core/inbox-types.ts`, `packages/inbox/priority.ts`, `packages/inbox/priorityWrites.ts`, `packages/inbox/held.ts`, `packages/inbox/components/PriorityLevelMenu.tsx`, `RowMenu.tsx`, `CopyMenus.tsx`, `InboxList.tsx`, `listDrops.tsx`, `rowParts.tsx`, `packages/inbox/thread/*` (menu props), `packages/inbox/App.tsx`, `packages/inbox/api.ts`, `packages/inbox/inbox.css`, `apps/hook/hooks/mod/inbox-contract.ts`, `apps/hook/hooks/mod/inbox-default-tools.ts`, `docs/agent-guides/inbox-messages.md`, the tests that go with them, `tests/dom-test-list.txt`, `tests/inbox-size-ceilings.json` (`App.tsx` 6179, `InboxList.tsx` 1259). The phone contract (`apps/mobile/contract/`) is regenerated, not patched.
- commits: upstream base before the first sync `7bfc9b5`. Fork commits `ee8b3db`, `a9f76d8`, `8d8eb70`, `6b216fd`, `0e3d59a`, merge `c7f645e`. Kept through the merges of `v0.29.17` (`8e214b0`) and `v0.29.18` (`8db2358`).
- reconstruct: from a clean upstream checkout, `git apply --3way .patches/gro-244-priority-levels.patch`, then `bun scripts/mobile/all.ts` and `bun scripts/mobile/check.ts`. If it does not apply, rebuild from `behaviour` above. In row menu tests, the fork's "Priority level" item goes right after "Add to Priority".
- verify: `bun run typecheck`; `bun test packages/shared/inbox/store-priority.test.ts packages/server/inbox-priority.test.ts packages/server/inbox-mcp-priority.test.ts packages/server/inbox-far-answers.test.ts packages/server/inbox-machines.test.ts packages/server/inbox-snooze.test.ts packages/inbox/held.test.ts`; DOM: `packages/inbox/priority.test.tsx`, `priorityDrag.test.tsx`, `rowMenu.test.tsx`, `pinnedThreads.test.tsx`, `paneFailureKeepsReply.test.tsx`, `panes/twoSlots.test.tsx`; e2e on the compiled binary: `tests/e2e/inbox-priority.spec.ts`, `inbox-row-menu.spec.ts`, `inbox-copy-message.spec.ts`, `inbox-request-guide.spec.ts`, `inbox-thread-drags.spec.ts`.
- retire-if: upstream adds levels and a manual order to thread Priority. Upstream's Board card priority (v0.29.15, linked mark `card-priority`) is a different feature and does not retire this.

## ci-released-tags-from-upstream: the heavy-mod CI lane reads two release tags from upstream
- status: active. Added by https://github.com/emo-eth/plannotator/pull/2 (GRO-283).
- intent: The fork's "Unit tests (heavy-mod)" CI job runs its tests instead of failing before them.
- rationale: The step "Fetch the released plugins' tags" runs `git fetch ... origin tag v0.28.8 tag v0.28.30`. The fork `emo-eth/plannotator` has no tags (GitHub's tag list is empty), so the fetch fails and the job stops. This happened on the v0.29.17 merge too. Both commits are already in fork `main`. Pushing `v*` tags to the fork is not the fix: a tag push starts `release.yml`.
- behaviour: In `.github/workflows/test.yml`, that step fetches the two tags from `https://github.com/backnotprop/plannotator.git` instead of `origin`. Read only, no token. The tests that use them (`packages/server/inbox-take-back-released.test.ts`, `packages/server/inbox-live-review-released.test.ts`) are unchanged.
- scope: `.github/workflows/test.yml`, one step.
- commits: see `git log -- .github/workflows/test.yml` on the PR branch.
- reconstruct: in the step named "Fetch the released plugins' tags", replace `origin` with the upstream URL. If upstream changes the tag list, keep its list.
- verify: the "Unit tests (heavy-mod)" job on the PR passes its "Fetch the released plugins' tags" step. Locally: `git fetch --no-tags --depth 1 https://github.com/backnotprop/plannotator.git tag v0.28.8 tag v0.28.30`.
- retire-if: the fork keeps upstream's tags (for example, a tag mirror that does not start `release.yml`), or upstream stops fetching these tags.

## gro-322-agent-profiles: named per-agent pairing profiles (--agent, PLANNOTATOR_AGENT)
- status: active. Merged into fork `main` by https://github.com/emo-eth/plannotator/pull/3 (merge commit `45ae87b`, 2026-12-04). Ticket: https://linear.app/emo-eth/issue/GRO-322
- intent: Give each paired cloud agent on one computer a named pairing profile, so many Grok Bots and other agents can share one Linux box without each command carrying `PLANNOTATOR_PAIRING` from a file.
- rationale: An environment variable is per host, so all agents on the box share one pairing, and prefixing every command with `PLANNOTATOR_PAIRING="$(cat ...)"` puts the string in the shell's history and in `ps`. A profile is named, per agent, mode 0600, and saved once with the string on stdin.
- behaviour: `plannotator inbox pair --agent <name>` reads the pairing string from stdin only, checks it with `decodeInboxAgentPairing`, and writes `<data dir>/agents/<name>.pairing` (folder 0700, file 0600, temp file plus rename). It prints one JSON line `{"agent":"<name>","saved":"<path>"}` and never the string. Names match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`. A paired command takes `--agent <name>` or `PLANNOTATOR_AGENT=<name>`; the flag wins. The CLI entry resolves one profile into `PLANNOTATOR_PAIRING` for the existing paired code. No fallback: missing profile exits 1 `agent_not_paired`; a selected agent with `PLANNOTATOR_PAIRING` set exits 2 `agent_conflict`; a profile another user can read or that is not a regular file exits 1 `agent_profile_unsafe`; a profile without a whole string exits 1 `agent_profile_invalid`. No agent selected keeps today's behavior. `plannotator routine --agent <harness>` keeps its own meaning: only `PLANNOTATOR_AGENT` selects a profile there.
- scope: `apps/hook/server/inbox-agent-profile.ts`, `apps/hook/server/inbox-pair-command.ts`, `apps/hook/server/inbox-agent-profile.test.ts`, the entry and help text in `apps/hook/server/index.ts` and `apps/hook/server/cli.ts`, the `PLANNOTATOR_AGENT` row in `docs/agent-guides/environment.md`, and step 2 of `apps/marketing/src/lib/inbox-cloud-agent.md`. The paired code paths are unchanged. No revocation, no LaunchAgent, no other guide change.
- commits: Upstream base: `7bfc9b5aaae548c66e6ecad4655857b85b1deb15` (`git merge-base origin/main upstream/main`). Change commit: `574fa9be63d54c5b18d4ca8b954a313e97094272`. The patch document and patch file are the commit after it. Merged into this branch with `v0.29.18` by https://github.com/emo-eth/plannotator/pull/2 (GRO-283); `.patches/gro-322-agent-profiles.patch` is now made against `v0.29.18`. On PR #2, `inbox-agent-profile.test.ts` gives its CLI child the stubbed agent PATH (`stubbedAgentClis()`), as `tests/agent-cli-stubs.test.ts` requires of every CLI test that starts an Inbox; it gave `process.env.PATH` before.
- reconstruct: From a clean upstream checkout, `git apply --3way .patches/gro-322-agent-profiles.patch`. Or cherry-pick `574fa9be63d54c5b18d4ca8b954a313e97094272` from `emo-eth/plannotator`.
- verify: `u2-scratch bun test apps/hook/server/inbox-agent-profile.test.ts tests/agent-cli-stubs.test.ts`; `u2-scratch bun test apps/hook/server/inbox-call-paired.test.ts apps/hook/server/card-command.test.ts apps/hook/server/routine-command.test.ts apps/hook/server/routine-command-cli.test.ts apps/hook/server/inbox-help.test.ts apps/marketing/inbox-launch.test.ts` (78 pass, 1 skip); `u2-scratch bun run typecheck`.
- retire-if: Upstream lands named per-agent pairing profiles (its own `--agent` profile selection and profile file). Then delete this branch's change and keep upstream's, moving any profile path or exit code that its implementation does not carry.

## ci-picker-knows-patch-records: the CI test picker knows PATCH.md and .patches
- status: active. Added by https://github.com/emo-eth/plannotator/pull/2 (GRO-283).
- intent: The "Checks" CI job's guard `scripts/ci-affected-map.test.ts` passes with the fork's patch record in the tree.
- rationale: That test requires every tracked top-level entry to be in `KNOWN_TOP` (`scripts/ci-affected.ts`). The fork's `PATCH.md` and `.patches/` were not, so "every tracked top-level entry ... is known to the picker" failed, and a change to them would plan as "runs everything".
- behaviour: `KNOWN_TOP` also lists `PATCH.md` and `.patches`. A change only to them plans like a docs change. No code or test reads them.
- scope: `scripts/ci-affected.ts`, `KNOWN_TOP` only.
- commits: see `git log -- scripts/ci-affected.ts` on the PR branch.
- reconstruct: add `'PATCH.md', '.patches'` to `KNOWN_TOP`, with the one-line fork comment.
- verify: `u2-scratch bun test scripts/ci-affected-map.test.ts` (the Checks job's "Guard the tree" step).
- retire-if: the fork drops PATCH.md, or upstream's picker accepts unknown top-level docs files.
