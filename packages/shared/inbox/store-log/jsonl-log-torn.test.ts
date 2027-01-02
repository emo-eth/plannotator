import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "../store";
import { MESSAGES_FILE, INBOX_PROJECTS_DIR } from "../schema";
import { writeInboxWorld } from "./world";
import { jsonlInboxLog } from "./jsonl-log";

const root = mkdtempSync(join(tmpdir(), "plannotator-jsonl-torn-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a refused append whose JSON reached disk without its newline is discarded before the next line", () => {
  let time = new Date("2026-12-01T09:00:00.000Z");
  const dataDir = join(root, "data");
  const world = writeInboxWorld({ dataDir, seed: 1111, steps: 10 });
  const store = world.store;
  const first = store.message(store.threadIds()[0]!)!;
  const project = store.allProjects().find((one) => one.id === first.project_id)!;
  const file = join(dataDir, "inbox", INBOX_PROJECTS_DIR, project.key, MESSAGES_FILE);
  const before = readFileSync(file, "utf8");
  const second = { v: 1, seq: store.cursor() + 1, at: time.toISOString(), kind: "message", id: "msg_refused", record: { ...first, id: "msg_refused", subject: "Refused", body: "refused" } };
  appendFileSync(file, JSON.stringify(second));

  const reopened = InboxStore.open(dataDir, { now: () => time, log: (dir) => jsonlInboxLog(dir, { readBytes: 23 }) });
  time = new Date("2026-12-01T09:01:00.000Z");
  reopened.sendMessage({ project_id: project.id, author: world.agents[0]!, subject: "Next", body: "next" });

  const saved = readFileSync(file, "utf8");
  expect(saved.startsWith(before)).toBe(true);
  expect(saved).not.toContain("msg_refused");
  expect(saved.split("\n").filter(Boolean).length).toBe(before.split("\n").filter(Boolean).length + 1);
});
