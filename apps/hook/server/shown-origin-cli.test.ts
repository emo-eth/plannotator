/**
 * What a review page is told about who sent it (GRO-1362), through the real CLI entry.
 * A Bronco bot's review read "Claude Code will address your feedback".
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { removeStubbedHtml, stubHookDistHtml } from "../../../tests/helpers/hook-dist-stub";
import { NO_BROWSER } from "../../../tests/helpers/no-browser";

let folder: string;
let stubs: string[] = [];

beforeAll(() => {
  stubs = stubHookDistHtml();
  folder = mkdtempSync(join(tmpdir(), "plannotator-shown-origin-"));
  writeFileSync(join(folder, "notes.md"), "# Notes");
});

afterAll(() => {
  removeStubbedHtml(stubs);
  rmSync(folder, { recursive: true, force: true });
});

/** Start a real annotate review from a shell with these variables, and ask its page for the origin. */
async function originOfReviewFrom(name: string, shell: Record<string, string>): Promise<string> {
  const data = join(folder, name);
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), "annotate", "notes.md", "--gate"], {
    cwd: folder,
    // Nothing of the shell that runs the tests: its own markers would answer.
    env: { PATH: process.env.PATH, HOME: folder, ...NO_BROWSER, PLANNOTATOR_DATA_DIR: data, PLANNOTATOR_REMOTE: "0", PLANNOTATOR_RELAY_URL: "http://127.0.0.1:9", ...shell },
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    const sessions = join(data, "sessions");
    for (let i = 0; i < 300; i++) {
      const file = existsSync(sessions) && readdirSync(sessions).find((f) => f.endsWith(".json"));
      if (file) {
        const { url } = JSON.parse(readFileSync(join(sessions, file), "utf8"));
        return (await (await fetch(new URL("/api/plan", url))).json()).origin;
      }
      await Bun.sleep(100);
    }
    throw new Error("the review did not start");
  } finally {
    child.kill();
    await child.exited;
  }
}

describe("the origin a review page gets", () => {
  test("a Bronco bot's shell is not Claude Code", async () => {
    expect(await originOfReviewFrom("bronco", { AI_AGENT: "bronco", PI_SESSION_ID: "s1" })).toBe("unnamed");
  }, 30_000);

  test("Claude Code's own shell still is", async () => {
    expect(await originOfReviewFrom("claude", { CLAUDECODE: "1" })).toBe("claude-code");
  }, 30_000);
});
