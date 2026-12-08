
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
import { INBOX_HOST_NAMES, inboxSentFromLine, type InboxMessage } from "@plannotator/core/inbox-types";
import { coordinatorStartNotice, coordinatorTellNotice } from "@plannotator/shared/inbox/coordinator-words";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import { hasCloudWake, type InboxCloudAgent, type InboxCloudAgents, type InboxCloudWakeAgent } from "./inbox-cloud-agents";
import { postCloudWebhook } from "./inbox-cloud-post";
import { swarmNoticeOf } from "./inbox-swarm-wake";
import { inboxAnswerOrderParagraph } from "@plannotator/core/inbox-answer-order";

const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
const POSTED = new Set(["started", "uncertain", "sending"]);

/**
 * A coordinator's start, send or tell (experimental `coordinator`): the notice a local agent's wake leads with
 * (coordinator-words.ts, its agent named from its host as there), so the words never read as the person's. Null: not one.
 */
function coordinatorNoticeOf(item: InboxMessage): string | null {
  const note = item.coordinator_note;
  if (note?.kind !== "start" && note?.kind !== "send" && note?.kind !== "tell") return null;
  const host = note.host && Object.hasOwn(INBOX_HOST_NAMES, note.host) ? INBOX_HOST_NAMES[note.host]! : "an agent";
  // A new thread to an agent already running (`send`) is not a session the coordinator started: the tell notice.
  return note.kind === "start" ? coordinatorStartNotice(host) : coordinatorTellNotice(host);
}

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
    const latest = store.message(item.id);
    const before = latest ? store.cloudWakeOf(latest, session) : null;
    if (before && before.state === wake.state && before.next_at === wake.next_at && before.run_url === wake.run_url && before.status === wake.status) return;
    try {
      store.recordCloudWake(item.id, wake, session, inboxCloudHostOf(agents.agent(session)?.preset ?? wake.preset ?? "other"));
    } catch {
    }
  };

  // The gap and the backoff are a thread's; in a ghost thread (Swarm) each member's own, as its wake state is.
  const slotOf = (threadId: string, session: string) => (store.ghostParentOf(threadId) ? `${threadId} ${session}` : threadId);

  const lastWakeOf = (threadId: string, session: string): number => {
    const slot = slotOf(threadId, session);
    const known = lastWake.get(slot);
    if (known !== undefined) return known;
    let latest = 0;
    for (const message of store.thread(threadId)?.messages ?? []) {
      const wake = slot === threadId ? message.cloud_wake : store.cloudWakeOf(message, session);
      if (wake && POSTED.has(wake.state)) latest = Math.max(latest, Date.parse(wake.at) || 0);
    }
    lastWake.set(slot, latest);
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
  // Words in a ghost thread (Swarm): its notice line first, as every other connection hands them.
  const wakeItem = (item: InboxMessage): InboxCloudWakeItem => {
    const from = inboxSentFromLine(item);
    const notice = swarmNoticeOf(store, item);
    const body = from ? `${item.body}\n\n${from}` : item.body;
    const coordinator = coordinatorNoticeOf(item);
    // GRO-390: the sitting's order rides the wake, so a cloud agent sees which answer came first.
    const digest = store.answerOrderDigestOf(item);
    const review = digest ? inboxAnswerOrderParagraph(digest, { threadId: item.thread_id }) : "";
    const withReview = review ? `${notice ? `${notice}\n\n${body}` : body}\n\n${review}` : notice ? `${notice}\n\n${body}` : body;
    return { id: item.id, at: item.created_at, body: withReview, files: item.attachments?.length ?? 0, ...(coordinator ? { coordinator } : {}) };
  };

  const wakeThread = async (agent: InboxCloudWakeAgent, threadId: string, listed: InboxMessage[]): Promise<number | null> => {
    const thread = store.thread(threadId);
    if (!thread) return null;
    const items = listed.filter((item) => store.handover.hand(item, agent.session, "cloud"));
    if (items.length === 0) return null;
    const at = now();
    const slot = slotOf(threadId, agent.session);
    lastWake.set(slot, at);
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
      const wait = Math.min((backoff.get(slot) ?? (options.retryMs ?? RETRY_FIRST_MS) / 2) * 2, RETRY_MAX_MS);
      backoff.set(slot, wait);
      lastWake.set(slot, 0);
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
        backoff.delete(slot);
        settle({ state: "started", ...(answer.run_url ? { run_url: answer.run_url } : {}) });
        return null;
      case "retry":
        return retryLater(answer.status);
      case "rate_limited":
        giveBack();
        lastWake.set(slot, 0);
        limitedUntil.set(agent.session, done + answer.wait_ms);
        settle({ state: "rate_limited", next_at: iso(done + answer.wait_ms) });
        log(`The cloud agent "${agent.name}" is at its hourly limit; the next wake waits.`);
        return done + answer.wait_ms;
      case "key_rejected":
        giveBack();
        lastWake.set(slot, 0);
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
    const addressed = store.pendingRepliesFor(sessions, { tags: true });
    const inOwned = store.pendingProjectReplies(owners, { tags: true });
    for (const agent of list) {
      const session = agent.session;
      const toIt = addressed.get(session) ?? [];
      const toItIds = new Set(toIt.map((item) => item.id));
      const items: InboxMessage[] = [];
      const seen = new Set<string>();
      for (const item of [...toIt, ...(inOwned.get(session) ?? [])]) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      // GRO-390: a later reply in this agent's review sitting, sent to another agent, so it learns its earlier
      // instructions were revised. A reply it already gets as owner or addressee is not listed twice.
      const owned = agents.ownedProjectId(agent);
      const noticeIds = new Set<string>();
      for (const notice of store.pendingAnswerOrderNotices(session, { owns: (projectId) => owned !== null && store.canonicalProjectId(projectId) === owned })) {
        if (seen.has(notice.message.id)) continue;
        seen.add(notice.message.id);
        noticeIds.add(notice.message.id);
        items.push(notice.message);
      }
      if (items.length === 0) continue;
      const waker = hasCloudWake(agent) ? agent : null;
      // Each item's wake state for this agent: a message's, or, in a ghost thread (Swarm), this member's own (its tag's),
      // so a second cloud member's wake never overwrites the first one's. `wakeOf` reads the item as listed, `wakeNow` now.
      const wakeOf = (item: InboxMessage) => store.cloudWakeOf(item, session);
      const wakeNow = (item: InboxMessage) => {
        const latest = store.message(item.id);
        return latest ? store.cloudWakeOf(latest, session) : null;
      };
      // The note that a session's questions moved never starts a run: it is for a session that comes on its own. Nor do
      // Ship's stop and closed lines (`ship_note` `stop`): a run started only to be told to stop would act on the PR.
      // Ship's update note (`watch`) wakes a shipping cloud agent as any reply would. An owner without a wake address
      // wakes nobody; nor does a reply in a project nobody owns (each explained once, below).
      const open: InboxMessage[] = [];
      for (const item of items) {
        // Words in a ghost thread (Swarm) are for the members they tag, each woken on its own: no project owner there.
        const ghost = store.ghostParentOf(item.thread_id) !== null;
        if (ghost && !toItIds.has(item.id) && !noticeIds.has(item.id)) continue;
        if (noticeIds.has(item.id)) {
          if (!waker) continue;
          if (startPass && wakeOf(item)?.state === "sending") setWake(item, session, { ...wakeOf(item)!, state: "uncertain" });
          const wake = wakeNow(item);
          if (wake?.name === agent.name && inboxCloudWakeSettled(wake)) {
            try { store.recordAnswerOrderNotice(item.id, session, "cloud"); } catch { /* already told, or the reply moved */ }
            continue;
          }
          open.push(item);
          continue;
        }
        const root = ghost ? null : store.message(item.thread_id);
        // A reply of another linked computer's thread (the far wake writes no root here): it reached this agent
        // because that computer handed it to it by name, so it is its addressee's — there is no project here to own.
        const head = root ? store.canonicalProjectId(root.project_id) : null;
        const owner = head === null ? agent : (ownerOf.get(head) ?? null);
        if (!owner) {
          explain(item.thread_id, `no cloud agent owns project ${store.project(head!)?.name ?? head}; the reply in ${threadName(item.thread_id)} waits`);
          continue;
        }
        if (owner.session !== session) continue;
        // Only what was written since it became the owner: setting an owner never wakes it for the project's backlog.
        if (head !== null && item.created_at < (agent.project_set_at ?? "")) continue;
        if (!waker) {
          explain(item.thread_id, `the cloud agent "${agent.name}" has no wake address; the reply in ${threadName(item.thread_id)} waits`);
          continue;
        }
        // A `sending` found at a start: the Inbox stopped before the answer came, and the wake is never sent again.
        if (startPass && wakeOf(item)?.state === "sending") setWake(item, session, { ...wakeOf(item)!, state: "uncertain" });
        if (POSTED.has(wakeOf(item)?.state ?? "")) store.handover.hand(item, session, "cloud");
        if (item.moved_note || item.ship_note?.kind === "stop") continue;
        const wake = wakeNow(item);
        if (wake?.name === agent.name && inboxCloudWakeSettled(wake)) continue;
        open.push(item);
      }
      const byThread = new Map<string, InboxMessage[]>();
      if (!waker || open.length === 0) continue;
      for (const item of open) (byThread.get(item.thread_id) ?? byThread.set(item.thread_id, []).get(item.thread_id)!).push(item);
      for (const [threadId, threadItems] of byThread) {
        if (stopped) return;
        if (agent.key_rejected_at) {
          for (const item of threadItems) {
            const wake = wakeOf(item);
            if (wake?.state !== "key_rejected" || wake.name !== agent.name) setWake(item, session, { state: "key_rejected", name: agent.name, preset: agent.preset, at: iso(now()) });
          }
          continue;
        }
        const t = now();
        const retryAt = Math.max(0, ...threadItems.map((item) => {
          const wake = wakeOf(item);
          return wake?.name === agent.name && (wake.state === "retrying" || wake.state === "rate_limited") ? Date.parse(wake.next_at ?? "") || 0 : 0;
        }));
        const due = Math.max(lastWakeOf(threadId, session) + gap, limitedUntil.get(session) ?? 0, retryAt);
        if (t < due) {
          for (const item of threadItems) {
            const state = wakeOf(item)?.state;
            if (state === "retrying" || state === "rate_limited") continue;
            setWake(item, agent.session, { state: "held", name: agent.name, preset: agent.preset, at: iso(t), next_at: iso(due) });
          }
          schedule(due);
          continue;
        }
        const lookAt = await wakeThread(waker, threadId, threadItems);
        if (lookAt !== null) schedule(lookAt);
        else {
          for (const item of threadItems) {
            if (!noticeIds.has(item.id) || !inboxCloudWakeSettled(wakeNow(item))) continue;
            try { store.recordAnswerOrderNotice(item.id, session, "cloud"); } catch { /* the reply moved */ }
          }
        }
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
    // An agent's words in a ghost thread (Swarm) wake the members they tag, as a person's do.
    if (message.author.kind !== "person" && !store.isGhostSay(message)) return;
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
            if (inboxCloudWakeSettled(store.cloudWakeOf(item, session))) continue;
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

