"""Plant one bug at a time in the scratch worktree, sweep, replay the shrunk trace, take the bug out again."""
import json, os, re, shutil, subprocess, sys
from pathlib import Path

TREE = Path(os.environ.get("PLANTS_TREE", "/Volumes/U2-4/herdr-wt.noindex/plannotator/gro-1135-plants"))
OUT = Path(os.environ.get("PLANTS_OUT", "/Users/emo/.local/state/tuner/gro-1135/plants"))
ENV = {**os.environ, "PATH": "/opt/homebrew/Cellar/bun/1.4.5/bin:" + os.environ["PATH"]}
LOG, STORE = "packages/shared/inbox/store-log/jsonl-log.ts", "packages/shared/inbox/store.ts"
SERVER, WAKE = "packages/server/inbox.ts", "packages/server/inbox-cloud-wake.ts"
SEEDS = 200

# name: (fault, what is wrong, [(file, old, new)])
PLANTS = {
    "crash": ("crash", "a start does not notice a line that a crash cut, so the next line is glued to it", [
        (LOG, "        if (reader.torn) this.tornFiles.add(path);\n", ""),
        (LOG, "    if (head.lines.torn) this.tornFiles.add(head.path);\n", "")]),
    "duplicate": ("duplicate", "send_message does not look for its idempotency key", [
        (STORE, "      for (const message of this.keyed(key)) {\n        // Across a combined project", "      for (const message of this.keyed(key).slice(0, 0)) {\n        // Across a combined project")]),
    "reorder": ("reorder", "a Send that arrives after its card was replaced is taken", [
        (STORE, "      if (record.superseded_by && dropped) {\n        dropped.push({ message_id: message.id, key: entry.key, reason: \"superseded\" });\n        return;\n      }\n", ""),
        (STORE, "      if (record.superseded_by) {\n        const by = { message_id: record.superseded_by.message_id, key: record.superseded_by.key ?? null };\n        throw refusalError({ code: \"question_superseded\", key: entry.key, superseded_by: by });\n      }\n", "")]),
    "disconnect": ("disconnect", "the bridge hands each reply out once, whether or not the answer arrived", [
        (SERVER, "  const bridgePoll = async (req: Request): Promise<Response> => {\n", "  const givenOnce = new Set<string>();\n  const bridgePoll = async (req: Request): Promise<Response> => {\n"),
        (SERVER, "      const commands = (items = handedOut()) => {\n", "      const commands = (all = handedOut()) => {\n        const items = all.filter((item) => !givenOnce.has(`${session} ${item.message.id}`));\n        for (const item of items) givenOnce.add(`${session} ${item.message.id}`);\n")]),
    "sse_drop": ("sse_drop", "a stream that connects again starts at the newest line, not after the last one it got", [
        (SERVER, "    const cursor = seqOf(req.headers.get(\"last-event-id\")) ??", "    const cursor = (req.headers.has(\"last-event-id\") ? store.cursor() : null) ??")]),
    "disk_slow": ("disk_slow", "a write that took over a second counts as failed, though it landed", [
        (LOG, "    try {\n      appendFileSync(file, `${prefix}${text}\\n`, { mode: 0o600 });\n", "    try {\n      const began = Date.now();\n      appendFileSync(file, `${prefix}${text}\\n`, { mode: 0o600 });\n      if (Date.now() - began > 1000) throw new Error(\"the write timed out\");\n")]),
    "disk_full": ("disk_full", "after a write that failed halfway, the next line is glued to the fragment", [
        (LOG, "      this.tornFiles.add(file);\n      throw error;\n", "      throw error;\n")]),
    "webhook_down": ("webhook_down", "a wake that could not connect is given up", [
        (WAKE, "    if (sent.kind === \"unreachable\") return retryLater();\n", "    if (sent.kind === \"unreachable\") {\n      giveBack();\n      settle({ state: \"failed\" });\n      return null;\n    }\n")]),
    "move": (None, "a move leaves the cards in the old project", [
        (LOG, "const MOVED_FILES = [MESSAGES_FILE, QUESTIONS_FILE, ", "const MOVED_FILES = [MESSAGES_FILE, ")]),
    "for_agent": (None, "a reply ignores the agent that the message named with for_agent", [
        (STORE, "    const addressed = input.to ?? (isPersonAuthor(message.author) && message.to ? message.to : (inboxForAgentTo(message) ?? undefined));\n    const to = handoff ?", "    const addressed = input.to ?? (isPersonAuthor(message.author) && message.to ? message.to : undefined);\n    const to = handoff ?")]),
    "priority": (None, "Priority is sorted by the latest message", [
        (STORE, "      .sort(compareRanked);\n  }\n\n  /**\n   * The person's Add to Priority", "      .sort((a, b) => this.listRow(b.thread_id)!.last_at.localeCompare(this.listRow(a.thread_id)!.last_at));\n  }\n\n  /**\n   * The person's Add to Priority")]),
}
KNOWN = {"answer-doubled-unrecorded", "answer-lost-unrecorded", "message-doubled-after-move", "refused-line-kept", "send-half-written", "unreadable-after-move"}


def sim(*args):
    done = subprocess.run(["bun", "sim/runner.ts", *map(str, args)], cwd=TREE, env=ENV, capture_output=True, text=True)
    return done.returncode, done.stdout + done.stderr


def failing(faults):
    """The seeds that break a rule that is not a known bug, with the first such rule."""
    traces = OUT / "sweep"
    shutil.rmtree(traces, ignore_errors=True)
    status, out = sim("--count", SEEDS, "--workers", 2, "--faults", faults, "--traces", traces)
    if status == 2:
        raise RuntimeError(out[-2000:])
    found = {}
    for path in traces.glob("seed-*.jsonl"):
        if not re.fullmatch(r"seed-\d+\.jsonl", path.name):
            continue
        with path.open() as file:
            header = json.loads(file.readline())
        rules = [p["rule"] for p in header["problems"] if p["rule"] not in KNOWN]
        if rules:
            found[header["seed"]] = rules[0]
    shutil.rmtree(traces, ignore_errors=True)
    return found


def restore():
    subprocess.run(["git", "checkout", "-q", "--", "packages"], cwd=TREE, check=True)


OUT.mkdir(parents=True, exist_ok=True)
results = json.loads((OUT / "results.json").read_text()) if (OUT / "results.json").exists() else {}
for name in sys.argv[1:] or PLANTS:
    fault, wrong, edits = PLANTS[name]
    restore()
    try:
        for file, old, new in edits:
            text = (TREE / file).read_text()
            assert text.count(old) == 1, f"{name}: {file} has the old text {text.count(old)} times"
            (TREE / file).write_text(text.replace(old, new))
        (OUT / f"{name}.patch").write_text(subprocess.run(["git", "diff"], cwd=TREE, capture_output=True, text=True, check=True).stdout)
        with_fault = failing(fault or "none")
        without = failing("none") if fault else {}
        only = {seed: rule for seed, rule in sorted(with_fault.items()) if seed not in without}
        row = {"fault": fault, "bug": wrong, "seeds": SEEDS, "caught": len(with_fault), "caught_without_fault": len(without) if fault else None}
        if only:
            seed, rule = next(iter(only.items()))
            sim("--seed", seed, "--faults", fault or "none", "--quiet", "--traces", OUT / name)
            trace = OUT / name / f"seed-{seed}.{rule}.jsonl"
            header = json.loads(trace.read_text().split("\n")[0])
            status, out = sim("--replay", trace, "--quiet")
            row |= {"seed": seed, "rule": rule, "detail": header["problems"][0]["detail"], "ops": len(header["ops"]), "strikes": header["strikes"], "trace": str(trace), "replay_exit": status, "byte_for_byte": "byte for byte" in out}
            restore()
            row["replay_without_bug_exit"] = sim("--replay", trace, "--quiet")[0]
        results[name] = row
        print(name, json.dumps(row), flush=True)
    finally:
        restore()
        (OUT / "results.json").write_text(json.dumps(results, indent=1) + "\n")
