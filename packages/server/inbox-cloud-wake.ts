
import {
  INBOX_CLOUD_WAKE_GAP_MS,
  inboxCloudAnswer,
  inboxCloudHostOf,
  inboxCloudWakeBody,
  inboxCloudWakeSettled,
  isInboxCloudSession,
  type InboxCloudWake,
  type InboxCloudWakeItem,
} from "@plannotator/core/inbox-cloud";
import { inboxSentFromLine, type InboxMessage } from "@plannotator/core/inbox-types";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import { hasCloudWake, type InboxCloudAgent, type InboxCloudAgents, type InboxCloudWakeAgent } from "./inbox-cloud-agents";
import { postCloudWebhook } from "./inbox-cloud-post";

const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
const POSTED = new Set(["started", "uncertain", "sending"]);

export interface InboxCloudWaker {
  status(session: string): "alive" | "dead" | null;
  agentsChanged(agents: readonly InboxCloudAgent[]): void;
  sweep(): Promise<void>;
  stop(): void;
}

export function createInboxCloudWake(options: {
  store: InboxStore;
  agents: InboxCloudAgents;
  pin: (session: string, root: string | null, name: string, host?: string) => void;
  threadUrl: (threadId: string) => string;
  now?: () => number;
  fetch?: typeof fetch;
  timeoutMs?: number;
  gapMs?: number;
  retryMs?: number;
  log?: (line: string) => void;
}): InboxCloudWaker {
  const { store, agents } = options;
  const now = options.now ?? Date.now;
  const gap = options.gapMs ?? INBOX_CLOUD_WAKE_GAP_MS;
  const log = options.log ?? ((line: string) => void process.stderr.write(`Inbox: ${line}\n`));
  let stopped = false;
  let first = true;
  const pinned = new Map<string, string>();
  const lastWake = new Map<string, number>();
  const backoff = new Map<string, number>();
  const limitedUntil = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextDue: number | null = null;

  const iso = (ms: number) => new Date(ms).toISOString();

  const pinAll = (list: readonly InboxCloudAgent[]) => {
    const seen = new Set<string>();
    for (const agent of list) {
      seen.add(agent.session);
      options.pin(agent.session, agents.homeRoot(agent), agent.name, inboxCloudHostOf(agent.preset));
      pinned.set(agent.session, agent.name);
    }
    for (const session of [...pinned.keys()]) {
      if (seen.has(session)) continue;
      options.pin(session, null, "");
      pinned.delete(session);
    }
  };

  const setWake = (item: InboxMessage, session: string, wake: InboxCloudWake) => {
    const before = store.message(item.id)?.cloud_wake;
    if (before && before.state === wake.state && before.next_at === wake.next_at && before.run_url === wake.run_url && before.status === wake.status) return;
    try {
      store.recordCloudWake(item.id, wake, session, inboxCloudHostOf(agents.agent(session)?.preset ?? wake.preset ?? "other"));
    } catch {
    }
  };

  const lastWakeOf = (threadId: string, name: string): number => {
    const known = lastWake.get(threadId);
    if (known !== undefined) return known;
    let latest = 0;
    for (const message of store.thread(threadId)?.messages ?? []) {
      const wake = message.cloud_wake;
      if (wake && wake.name === name && POSTED.has(wake.state)) latest = Math.max(latest, Date.parse(wake.at) || 0);
    }
    lastWake.set(threadId, latest);
    return latest;
  };

  // A reply that waits for a cloud agent and wakes nobody is explained once per thread per process, not every sweep:
  // its project has no owner, or its owner has no wake address (GRO-324).
  const explained = new Set<string>();
  const explain = (threadId: string, line: string) => {
    if (explained.has(threadId)) return;
    explained.add(threadId);
    log(line);
  };
  const threadName = (threadId: string): string => {
    const thread = store.thread(threadId);
    return thread?.thread_name || thread?.subject || threadId;
  };

  const schedule = (due: number) => {
    if (stopped) return;
    if (nextDue !== null && nextDue <= due && timer) return;
    if (timer) clearTimeout(timer);
    nextDue = due;
    timer = setTimeout(() => {
      timer = null;
      nextDue = null;
      void sweep();
    }, Math.max(0, due - now()) + 10);
    (timer as { unref?: () => void }).unref?.();
  };

  // Where the person wrote it, when away from this computer (inbox-sent-from.ts): the one line under their words.
  const wakeItem = (item: InboxMessage): InboxCloudWakeItem => {
    const from = inboxSentFromLine(item);
    return { id: item.id, at: item.created_at, body: from ? `${item.body}\n\n${from}` : item.body, files: item.attachments?.length ?? 0 };
  };

  const wakeThread = async (agent: InboxCloudWakeAgent, threadId: string, listed: InboxMessage[]): Promise<number | null> => {
    const thread = store.thread(threadId);
    if (!thread) return null;
    const items = listed.filter((item) => store.handover.hand(item, agent.session, "cloud"));
    if (items.length === 0) return null;
    const at = now();
    lastWake.set(threadId, at);
    for (const item of items) setWake(item, agent.session, { state: "sending", name: agent.name, preset: agent.preset, at: iso(at) });
    const context = store.wakeContext(items[items.length - 1]!, agent.session);
    const body = inboxCloudWakeBody(agent.preset, {
      name: agent.name,
      thread: { id: threadId, subject: thread.thread_name || thread.subject || "", url: options.threadUrl(threadId) },
      items: items.map(wakeItem),
      open: { questions: context.open_questions, actions: context.open_actions },
    });
    const sent = await postCloudWebhook(agent, body, { fetch: options.fetch, timeoutMs: options.timeoutMs });
    const done = now();
    const settle = (wake: Omit<InboxCloudWake, "name" | "at">) => {
      for (const item of items) setWake(item, agent.session, { ...wake, name: agent.name, preset: agent.preset, at: iso(done) } as InboxCloudWake);
    };
    const giveBack = () => {
      for (const item of items) store.handover.giveBack(item.id, agent.session);
    };
    const retryLater = (status?: number): number => {
      giveBack();
      const wait = Math.min((backoff.get(threadId) ?? (options.retryMs ?? RETRY_FIRST_MS) / 2) * 2, RETRY_MAX_MS);
      backoff.set(threadId, wait);
      lastWake.set(threadId, 0);
      settle({ state: "retrying", next_at: iso(done + wait), ...(status ? { status } : {}) });
      log(`Could not wake the cloud agent "${agent.name}"${status ? ` (it answered ${status})` : " (no connection)"}. Trying again later.`);
      return done + wait;
    };
    if (sent.kind === "timeout") {
      settle({ state: "uncertain" });
      log(`The cloud agent "${agent.name}" did not answer in time; that wake is not sent again.`);
      return null;
    }
    if (sent.kind === "unreachable") return retryLater();
    const answer = inboxCloudAnswer(agent.preset, sent.status, sent.retryAfter, sent.body, done);
    switch (answer.kind) {
      case "started":
        backoff.delete(threadId);
        settle({ state: "started", ...(answer.run_url ? { run_url: answer.run_url } : {}) });
        return null;
      case "retry":
        return retryLater(answer.status);
      case "rate_limited":
        giveBack();
        lastWake.set(threadId, 0);
        limitedUntil.set(agent.session, done + answer.wait_ms);
        settle({ state: "rate_limited", next_at: iso(done + answer.wait_ms) });
        log(`The cloud agent "${agent.name}" is at its hourly limit; the next wake waits.`);
        return done + answer.wait_ms;
      case "key_rejected":
        giveBack();
        lastWake.set(threadId, 0);
        settle({ state: "key_rejected", status: answer.status });
        agents.markKeyRejected(agent.session);
        log(`The cloud agent "${agent.name}" refused its key. Paste the new key in Settings → Remote devices.`);
        return null;
      case "failed":
        giveBack();
        settle({ state: "failed", status: answer.status });
        log(`Could not wake the cloud agent "${agent.name}" (it answered ${answer.status}).`);
        return null;
    }
  };

  const sweepOnce = async (): Promise<void> => {
    const list = agents.list();
    const sessions = new Set(list.map((agent) => agent.session));
    if (sessions.size === 0) return;
    const startPass = first;
    first = false;
    // The project each agent owns (GRO-324): its `project_id`, one owner per project; an agent with none owns nothing.
    const ownerOf = new Map<string, InboxCloudAgent>();
    const owners = new Map<string, Set<string>>();
    for (const agent of list) {
      const owned = agents.ownedProjectId(agent);
      if (!owned) continue;
      ownerOf.set(owned, agent);
      owners.set(agent.session, new Set([owned]));
    }
    // What the person wrote to a cloud session (addressed or tagged), and every person's message in a project a cloud
    // agent owns — whoever the thread's author is, whoever the reply names: its owner hears, and nobody else (GRO-324).
    // Only what was written since the project was set: setting an owner must not wake it for the project's backlog.
    const addressed = store.pendingRepliesFor(sessions, { tags: true });
    const inOwned = store.pendingProjectReplies(owners, { tags: true });
    for (const agent of list) {
      const items: InboxMessage[] = [];
      const seen = new Set<string>();
      const since = agent.project_set_at ?? "";
      const owned = (inOwned.get(agent.session) ?? []).filter((item) => item.created_at >= since);
      for (const item of [...(addressed.get(agent.session) ?? []), ...owned]) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      if (items.length === 0) continue;
      const waker = hasCloudWake(agent) ? agent : null;
      // The note that a session's questions moved never starts a run: it is for a session that comes on its own. Nor do
      // Ship's stop and closed lines (`ship_note` `stop`): a run started only to be told to stop would act on the PR.
      // Ship's update note (`watch`) wakes a shipping cloud agent as any reply would. An owner without a wake address
      // wakes nobody; nor does a reply in a project nobody owns (each explained once, below).
      const open: InboxMessage[] = [];
      for (const item of items) {
        const root = store.message(item.thread_id);
        // A reply of another linked computer's thread (the far wake writes no root here): it reached this agent
        // because that computer handed it to it by name, so it is its addressee's — there is no project here to own.
        const head = root ? store.canonicalProjectId(root.project_id) : null;
        const owner = head === null ? agent : (ownerOf.get(head) ?? null);
        if (!owner) {
          explain(item.thread_id, `no cloud agent owns project ${store.project(head!)?.name ?? head}; the reply in ${threadName(item.thread_id)} waits`);
          continue;
        }
        if (owner.session !== agent.session) continue;
        if (!waker) {
          explain(item.thread_id, `the cloud agent "${agent.name}" has no wake address; the reply in ${threadName(item.thread_id)} waits`);
          continue;
        }
        // A `sending` found at a start: the Inbox stopped before the answer came, and the wake is never sent again.
        if (startPass && item.cloud_wake?.state === "sending") setWake(item, agent.session, { ...item.cloud_wake, state: "uncertain" });
        if (POSTED.has(item.cloud_wake?.state ?? "")) store.handover.hand(item, agent.session, "cloud");
        if (item.moved_note || item.ship_note?.kind === "stop") continue;
        if (item.cloud_wake?.name === agent.name && inboxCloudWakeSettled(item.cloud_wake)) continue;
        open.push(item);
      }
      const byThread = new Map<string, InboxMessage[]>();
      if (!waker || open.length === 0) continue;
      for (const item of open) (byThread.get(item.thread_id) ?? byThread.set(item.thread_id, []).get(item.thread_id)!).push(item);
      for (const [threadId, threadItems] of byThread) {
        if (stopped) return;
        if (agent.key_rejected_at) {
          for (const item of threadItems) if (item.cloud_wake?.state !== "key_rejected" || item.cloud_wake.name !== agent.name) setWake(item, agent.session, { state: "key_rejected", name: agent.name, preset: agent.preset, at: iso(now()) });
          continue;
        }
        const t = now();
        const retryAt = Math.max(
          0,
          ...threadItems.map((item) =>
            item.cloud_wake?.name === agent.name && (item.cloud_wake.state === "retrying" || item.cloud_wake.state === "rate_limited")
              ? Date.parse(item.cloud_wake.next_at ?? "") || 0
              : 0,
          ),
        );
        const due = Math.max(lastWakeOf(threadId, agent.name) + gap, limitedUntil.get(agent.session) ?? 0, retryAt);
        if (t < due) {
          for (const item of threadItems) {
            const state = item.cloud_wake?.state;
            if (state === "retrying" || state === "rate_limited") continue;
            setWake(item, agent.session, { state: "held", name: agent.name, preset: agent.preset, at: iso(t), next_at: iso(due) });
          }
          schedule(due);
          continue;
        }
        const lookAt = await wakeThread(waker, threadId, threadItems);
        if (lookAt !== null) schedule(lookAt);
      }
    }
  };

  let sweeping: Promise<void> | null = null;
  let again = false;
  const sweep = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (sweeping) {
      again = true;
      return sweeping;
    }
    sweeping = (async () => {
      try {
        do {
          again = false;
          await sweepOnce();
        } while (again && !stopped);
      } catch (error) {
        log(`the cloud wake could not run: ${error instanceof Error ? error.name : "error"}`);
      } finally {
        sweeping = null;
      }
    })();
    return sweeping;
  };

  let queued = false;
  const unsubscribe = store.subscribe((line) => {
    if (line.kind !== "message") return;
    const message = line.record as InboxMessage;
    if (message.author.kind !== "person") return;
    if (queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      void sweep();
    }, 0);
  });

  pinAll(agents.list());
  void sweep();

  return {
    status: (session) => (!isInboxCloudSession(session) ? null : agents.agent(session) ? "alive" : "dead"),
    agentsChanged: (list) => {
      const paired = new Set(list.map((agent) => agent.session));
      const gone = new Set([...pinned.keys()].filter((session) => !paired.has(session)));
      if (gone.size > 0) {
        for (const [session, items] of store.pendingRepliesFor(gone, { tags: true })) {
          for (const item of items) {
            if (inboxCloudWakeSettled(item.cloud_wake)) continue;
            setWake(item, session, { state: "unpaired", name: pinned.get(session) ?? "the cloud agent", at: iso(now()) });
          }
        }
      }
      pinAll(list);
      for (const agent of list) if (!agent.key_rejected_at) limitedUntil.delete(agent.session);
      void sweep();
    },
    sweep,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    },
  };
}

