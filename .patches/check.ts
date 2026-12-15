#!/usr/bin/env bun
/**
 * Fork only (PATCH.md `fork-patch-record`). Proves PATCH.md accounts for every change the fork makes on top of upstream,
 * and checks the patch-file undo commands in its "How to take each change out" table. Writes nothing: it uses throwaway git indexes.
 *
 *   bun .patches/check.ts            claims check: every changed path is reproduced by a patch or claimed by one entry
 *   bun .patches/check.ts --rollback also dry-runs each `git apply -R .patches/...` undo command against HEAD
 *
 * Claims: a path the patches do not reproduce must be named on exactly one entry's `- claims:` line.
 * Exit 0 only when there are zero unclaimed, doubly claimed or stale paths (and, with --rollback, no failing rollback).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const doc = readFileSync(join(root, "PATCH.md"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "patchmd-check-"));
let indexes = 0;

function git(args: string[], index?: string): { ok: boolean; out: string; err: string } {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}
function must(args: string[], index?: string): string {
  const r = git(args, index);
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.err.trim()}`);
  return r.out;
}
function indexAt(ref: string): string {
  const index = join(scratch, `index-${indexes++}`);
  must(["read-tree", ref], index);
  return index;
}

const base = /^Upstream base: release tag `([^`]+)`/m.exec(doc)?.[1];
const order = /^Patch order: (.*?)\. /m.exec(doc)?.[1]?.match(/`[^`]+`/g)?.map((s) => s.slice(1, -1));
if (!base || !order?.length) throw new Error("PATCH.md: no `Upstream base: release tag` or `Patch order:` line");

const claims = new Map<string, string[]>();
let entry = "";
for (const line of doc.split("\n")) {
  const h = /^## ([a-z0-9-]+):/.exec(line);
  if (h) entry = h[1]!;
  else if (/^## /.test(line)) entry = "";
  if (entry && line.startsWith("- claims:")) {
    for (const m of line.matchAll(/`([^`]+)`/g)) claims.set(m[1]!, [...(claims.get(m[1]!) ?? []), entry]);
  }
}

let bad = 0;
try {
  const index = indexAt(base);
  for (const id of order) must(["apply", "--cached", "--binary", join(root, ".patches", `${id}.patch`)], index);
  const tree = must(["write-tree"], index).trim();
  const left = must(["diff", "--name-only", tree, "HEAD"]).split("\n").filter(Boolean);
  const total = must(["diff", "--name-only", base, "HEAD"]).split("\n").filter(Boolean).length;
  for (const path of left) {
    const by = claims.get(path) ?? [];
    if (by.length !== 1) {
      bad++;
      console.log(by.length ? `claimed twice: ${path} (${by.join(", ")})` : `UNCLAIMED: ${path}`);
    }
  }
  for (const path of claims.keys()) {
    if (!left.includes(path)) {
      bad++;
      console.log(`stale claim (the patches already give it, or it does not differ): ${path}`);
    }
  }
  console.log(`claims: ${total} paths differ from ${base}; ${total - left.length} come from ${order.length} patch files, ${left.length} from claims lines; ${bad} problems`);

  if (process.argv.includes("--rollback")) {
    // Each "undo" code span (`git apply -R .patches/a.patch && git apply -R .patches/b.patch ...`) is one ordered dry run on HEAD.
    for (const m of doc.matchAll(/`(git apply -R [^`]+)`/g)) {
      const files = [...m[1]!.matchAll(/git apply -R (\.patches\/[a-z0-9-]+\.patch)/g)].map((f) => f[1]!);
      if (!files.length) continue; // prose such as `git apply -R --check`, not an undo command
      const at = indexAt("HEAD");
      let failed = "";
      for (const f of files) {
        const r = git(["apply", "--cached", "--binary", "-R", join(root, f)], at);
        if (!r.ok) { failed = `${f}: ${r.err.trim().split("\n")[0]}`; break; }
      }
      if (failed) bad++;
      console.log(`${failed ? "FAIL" : "pass"} ${m[1]}${failed ? ` (${failed})` : ""}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
