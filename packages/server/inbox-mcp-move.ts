/**
 * Move for agents: the `move_thread` tool (the `plannotator_inbox` action of
 * that name, and `plannotator inbox call move_thread`). Lets an agent move one
 * thread to another project through `InboxStore.moveThread`, on this machine or
 * a linked one, and move it back with the `from` the answer carries.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { InboxError } from "@plannotator/shared/inbox/schema";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import type { MachineMoveAnswer } from "./inbox-machines";
import { guarded, okComplete } from "./inbox-mcp-result";

export const INBOX_MOVE_DESCRIPTION =
  "Move one thread to another project. Its messages, questions, annotations, PRs, cards that link only it and swarm move with it; Priority, reply drafts, pins and snoozes stay. The answer gives `from`: move it back there to undo. A thread on a linked machine moves on that machine.";

export interface InboxMoveMcpContext {
  store: InboxStore;
  /** A thread only a linked machine holds, through the forward and the outbox. Null: no linked machine lists it. Absent: no machines here. */
  moveOnMachine?: (threadId: string, projectId: string) => Promise<MachineMoveAnswer | null>;
}

function summaryLine(move: { thread_id: string; to: string; moved: boolean }, project: string, where = ""): string {
  return move.moved ? `Moved thread ${move.thread_id} to ${project}${where}.` : `Thread ${move.thread_id} is already in ${project}${where}. Nothing changed.`;
}

export function registerInboxMoveTool(server: McpServer, context: InboxMoveMcpContext): void {
  server.registerTool(
    "move_thread",
    {
      title: "Move a thread to another project",
      description: INBOX_MOVE_DESCRIPTION,
      inputSchema: z
        .object({
          thread_id: z.string().describe("The thread to move (or a message id in it, on this computer)."),
          project_id: z.string().describe("The project to move it to: its `prj_…` id (`plannotator inbox projects` lists them)."),
          agent_session: z.string().optional().describe("Session id (filled by the connection)."),
          agent_host: z.string().optional().describe("Agent host (filled by the connection)."),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) =>
      guarded(async () => {
        if (!input.thread_id.trim()) throw new InboxError("validation_error", "thread_id: required.", { field: "thread_id" });
        if (!input.project_id.trim()) throw new InboxError("validation_error", "project_id: required.", { field: "project_id" });
        const threadId = context.store.message(input.thread_id)?.thread_id ?? null;
        if (threadId) {
          const move = context.store.moveThread(threadId, input.project_id);
          return okComplete(summaryLine(move, context.store.project(move.to)?.name ?? move.to), {
            thread_id: move.thread_id,
            from: move.from,
            to: move.to,
            moved: move.moved,
          });
        }
        const far = await context.moveOnMachine?.(input.thread_id, input.project_id);
        if (!far) throw new InboxError("thread_not_found", `No thread ${input.thread_id}.`);
        // The sentences ride the structured result too: an MCP client may show the agent only that.
        if (far.held) return okComplete(far.held, { thread_id: input.thread_id, machine: far.machine, held: far.held });
        if (!far.move) throw new InboxError("not_delivered", `Not delivered to ${far.name}.`);
        return okComplete(summaryLine(far.move, far.move.to, ` on ${far.name}`), {
          thread_id: far.move.thread_id,
          from: far.move.from,
          to: far.move.to,
          moved: far.move.moved,
          machine: far.machine,
        });
      }),
  );
}
