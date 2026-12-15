/**
 * Thread state for agents: the `thread_state` tool (the `plannotator_inbox` action of that name, and `plannotator
 * inbox call thread_state`; GRO-509). Read a thread's lifecycle state, mark it finished, rejected, working or
 * stalled (or clear the mark), or list the threads in a state. The same rules as the person's own (`InboxStore.setLifecycle`):
 * finished and rejected archive the thread, working and stalled unarchive it. It writes no message.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { INBOX_LIFECYCLE_LABELS, INBOX_LIFECYCLE_NOTE_MAX, INBOX_LIFECYCLE_STATES, isInboxLifecycleMark, isInboxLifecycleState, type InboxLifecycleList, type InboxRowLifecycle } from "@plannotator/core/inbox-lifecycle";
import { isInboxId } from "@plannotator/core/inbox-types";
import { InboxError } from "@plannotator/shared/inbox/schema";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import { INBOX_LIFECYCLE_LIMIT, inboxLifecycleListOf, lifecycleDecorator, threadLifecycle, type InboxRowDecorator } from "./inbox-lifecycle";
import { guarded, okComplete } from "./inbox-mcp-result";

export const INBOX_THREAD_STATE_DESCRIPTION = "Read or set a thread's state (finished, rejected, working, stalled), or list threads by state.";

export interface InboxLifecycleMcpContext {
  store: InboxStore;
  /** The list's row decorator, so a launched thread's run reads as working (inbox.ts). Absent: the store's rows as they are. */
  rowDecorator?: () => InboxRowDecorator;
}

function stateLine(threadId: string, lifecycle: InboxRowLifecycle): string {
  const mark = lifecycle.mark ? ` (marked ${lifecycle.mark.state} by the ${lifecycle.mark.by}${lifecycle.mark.note ? `: ${lifecycle.mark.note}` : ""})` : "";
  return `Thread ${threadId} is ${lifecycle.state}${mark}; last moved ${lifecycle.moved_at}.`;
}

function listText(list: InboxLifecycleList, states: string): string {
  const counts = INBOX_LIFECYCLE_STATES.map((state) => `${state} ${list.counts[state]}`).join(", ");
  const rows = list.threads.map((t) => `${t.state}\t${t.thread_id}\t${t.moved_at}\t${t.project.name}\t${t.subject ?? t.thread_name ?? ""}`);
  return [`Threads (${states}): ${list.threads.length} listed. Counts: ${counts}. Stalled after ${list.stall_hours}h without movement.`, ...rows].join("\n");
}

export function registerInboxLifecycleTool(server: McpServer, context: InboxLifecycleMcpContext): void {
  const decorator = () => context.rowDecorator?.() ?? lifecycleDecorator(context.store, (row) => row);
  server.registerTool(
    "thread_state",
    {
      title: "A thread's state",
      description: INBOX_THREAD_STATE_DESCRIPTION,
      inputSchema: z
        .object({
          thread_id: z.string().optional().describe("Thread or message id: alone, read its state; with `state`, set it."),
          state: z.string().optional().describe("finished or rejected (archives the thread), working or stalled (unarchives it), or clear (removes the mark)."),
          note: z.string().optional().describe(`Why (with state; up to ${INBOX_LIFECYCLE_NOTE_MAX} characters).`),
          list: z.string().optional().describe(`List threads in this state: ${INBOX_LIFECYCLE_STATES.join(", ")}.`),
          project_id: z.string().optional().describe("With list: only this project (`prj_…`)."),
          agent_session: z.string().optional().describe("Session id (filled by the connection)."),
          agent_host: z.string().optional().describe("Agent host (filled by the connection)."),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) =>
      guarded(() => {
        const { store } = context;
        if (input.list !== undefined) {
          if (input.thread_id !== undefined || input.state !== undefined || input.note !== undefined) {
            throw new InboxError("validation_error", "list: do not pass thread_id, state or note with it.", { field: "list" });
          }
          if (!isInboxLifecycleState(input.list)) throw new InboxError("validation_error", `list: ${INBOX_LIFECYCLE_STATES.join(", ")}.`, { field: "list" });
          let project: string | null = null;
          if (input.project_id !== undefined) {
            if (!isInboxId("prj", input.project_id) || !store.project(input.project_id)) throw new InboxError("project_not_found", `No project ${input.project_id}.`, { field: "project_id" });
            project = store.canonicalProjectId(input.project_id);
          }
          const decorate = decorator();
          const now = Date.now();
          const list = inboxLifecycleListOf(store.listRows().map(decorate), { states: [input.list], project, limit: INBOX_LIFECYCLE_LIMIT }, now);
          return okComplete(listText(list, `${INBOX_LIFECYCLE_LABELS[input.list]}`), { ...list });
        }
        if (input.project_id !== undefined) throw new InboxError("validation_error", "project_id: only with list.", { field: "project_id" });
        if (input.thread_id === undefined || !input.thread_id.trim()) throw new InboxError("validation_error", "thread_id: required (or pass list).", { field: "thread_id" });
        const threadId = store.message(input.thread_id)?.thread_id;
        if (!threadId) throw new InboxError("thread_not_found", `No thread ${input.thread_id}.`);
        if (input.state === undefined) {
          if (input.note !== undefined) throw new InboxError("validation_error", "note: only with state.", { field: "note" });
          const lifecycle = threadLifecycle(store, decorator(), threadId);
          return okComplete(stateLine(threadId, lifecycle), { thread_id: threadId, lifecycle });
        }
        if (input.state !== "clear" && !isInboxLifecycleMark(input.state)) {
          throw new InboxError("validation_error", "state: finished, rejected, working, stalled or clear.", { field: "state" });
        }
        const { before } = store.setLifecycle(threadId, input.state === "clear" ? null : input.state, "agent", input.note);
        const lifecycle = threadLifecycle(store, decorator(), threadId);
        return okComplete(stateLine(threadId, lifecycle), { thread_id: threadId, before, lifecycle });
      }),
  );
}
