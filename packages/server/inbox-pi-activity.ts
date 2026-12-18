import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { inboxLaunchTokenOk } from "@plannotator/core/inbox-launch-choice";
import { INBOX_RUN_STEPS_KEPT, inboxStepDetail, inboxStepLabel, type InboxRunStep, type InboxRunSteps } from "@plannotator/core/inbox-run-steps";
import { inboxToolStepWords } from "@plannotator/core/inbox-run-step-words";
import type { InboxLaunchRecord } from "@plannotator/core/inbox-types";
import { piSessionHeader } from "./inbox-launch-pi";

async function* recentEntries(file: string, size: number) {
  const source = Bun.file(file);
  const parts: Buffer[] = [];
  let tail = true;
  while (size > 0) {
    const start = Math.max(0, size - 64 * 1024);
    const bytes = Buffer.from(await source.slice(start, size).arrayBuffer());
    let end = bytes.length;
    while (end > 0) {
      const newline = bytes.lastIndexOf(10, end - 1);
      const head = bytes.subarray(newline + 1, end);
      if (newline < 0 && start > 0) {
        parts.push(head);
        break;
      }
      const line = parts.length ? Buffer.concat([head, ...parts.reverse()]) : head;
      parts.length = 0;
      end = newline;
      if (!line.length) continue;
      try {
        yield JSON.parse(line.toString("utf8"));
      } catch (error) {
        if (!tail || !(error instanceof SyntaxError)) throw error;
      }
      tail = false;
    }
    size = start;
  }
}

/** Older launches and a restart of the Inbox have no in-memory RPC frames. Never open a second session to read them. */
export async function savedPiActivity(dir: string, launch: InboxLaunchRecord): Promise<{ steps: InboxRunSteps | null; model: string | null } | null> {
  if ((launch.agent !== "pi" && launch.agent !== "oh-my-pi") || !launch.session_ref || launch.deleted_at) return null;
  try {
    const file = JSON.parse(await readFile(join(dir, "pi-session.json"), "utf8"))?.file;
    if (typeof file !== "string" || !file.endsWith(".jsonl")) return null;
    const stat = await lstat(file);
    if (!stat.isFile() || piSessionHeader(file, 65_536)?.id !== launch.session_ref) return null;
    const steps: InboxRunStep[] = [];
    let model: string | null = null;
    const results = new Map<string, { end: number; failed: boolean }>();
    for await (const entry of recentEntries(file, stat.size)) {
      const msg = entry?.message;
      if (entry?.type === "model_change" && !model) {
        const choice = entry.model ?? (entry.provider && entry.modelId ? `${entry.provider}/${entry.modelId}` : null);
        if (inboxLaunchTokenOk(choice)) model = choice;
      }
      if (entry?.type !== "message") continue;
      if (msg?.role === "user" && steps.length) break;
      const at = Date.parse(entry.timestamp) || (typeof msg?.timestamp === "number" ? msg.timestamp : stat.mtimeMs);
      if (msg?.role === "toolResult" && typeof msg.toolCallId === "string") {
        results.set(msg.toolCallId, { end: at, failed: msg.isError === true });
        continue;
      }
      if (msg?.role !== "assistant") continue;
      if (!model && typeof msg.provider === "string" && typeof msg.model === "string") model = `${msg.provider}/${msg.model}`;
      if (!Array.isArray(msg.content)) continue;
      for (let i = msg.content.length - 1; i >= 0; i--) {
        const part = msg.content[i];
        if (part?.type !== "toolCall" && part?.type !== "text") continue;
        const words = part.type === "toolCall" ? inboxToolStepWords({ name: typeof part.name === "string" ? part.name : null, input: part.arguments }) : { label: "Writing", detail: part.text };
        const result = part.type === "toolCall" ? results.get(part.id) : undefined;
        const detail = part.type === "toolCall" && !result ? "No result recorded" : inboxStepDetail(words.detail);
        if (part.type === "text" && !detail) continue;
        steps.push({ n: 0, label: inboxStepLabel(words.label), ...(detail ? { detail } : {}), at, end: result?.end ?? at, ...(result?.failed ? { failed: true } : {}) });
        if (steps.length === INBOX_RUN_STEPS_KEPT) break;
      }
      if (steps.length === INBOX_RUN_STEPS_KEPT) break;
    }
    steps.reverse().forEach((step, i) => { step.n = i + 1; });
    return { model, steps: steps.length ? { launch_id: launch.id, turn_at: steps[0]!.at, ended_at: stat.mtimeMs, heard_at: stat.mtimeMs, count: steps.length, steps } : null };
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code) return null;
    throw error;
  }
}
