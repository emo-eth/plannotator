/** The simulator itself: what a crash, a full disk, a clock and a seed mean to the code that runs in it. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Disk, fsError, type Gate } from "./disk";
import { Kernel } from "./kernel";
import { compile, Process } from "./machine";

/** A machine that runs one small program, which leaves its results in `exports`. */
function machine(program: string, gate: Gate = () => null) {
  const kernel = new Kernel(1, { faults: [], strikes: null });
  const disk = new Disk(() => kernel.wall());
  disk.folder("/Users/sim");
  const ended: unknown[] = [];
  const network = { ports: new Map(), fetch: () => Promise.reject(new Error("no network")) };
  const start = () => new Process("program", kernel, network, () => disk, gate, compile(`(function (exports, require) { ${program} })`), (error) => ended.push(error));
  return { kernel, disk, ended, start, out: (process: Process) => process.exports as unknown as Record<string, unknown> };
}

describe("the simulated machine", () => {
  test("an hour of waiting takes simulated time, and the program's clock shows it", async () => {
    const { kernel, start, out } = machine("const began = Date.now(); setTimeout(() => { exports.waited = Date.now() - began; }, 3_600_000);");
    const process = start();
    await kernel.run(4_000_000, () => {});
    expect(out(process).waited).toBe(3_600_000);
  });

  test("a crash in a write leaves the part that was written, and nothing the process does later has an effect", async () => {
    let running: Process;
    const { kernel, disk, start } = machine(
      "const fs = require('node:fs'); setTimeout(() => { try { fs.writeFileSync('/Users/sim/a', 'whole'); } catch {} fs.writeFileSync('/Users/sim/b', 'after'); }, 1); setTimeout(() => fs.writeFileSync('/Users/sim/c', 'later'), 5);",
      ({ bytes }) => (bytes === null ? null : { keep: 2, then: () => { running.kill(); throw fsError("EIO", "write"); } }),
    );
    running = start();
    await kernel.run(100, () => {});
    expect([disk.text("/Users/sim/a"), disk.text("/Users/sim/b"), disk.text("/Users/sim/c")]).toEqual(["wh", null, null]);
  });

  test("an exception that nobody caught ends the process", async () => {
    const { kernel, ended, start } = machine("setTimeout(() => { throw new Error('lost'); }, 1);");
    start();
    await kernel.run(10, () => {});
    expect(ended.map(String)).toEqual(["Error: lost"]);
  });

  test("what is not simulated stops the run and is named", () => {
    const { kernel, start } = machine("require('node:dgram');");
    expect(start).toThrow('require("node:dgram") is not simulated');
    expect(kernel.problems.map((problem) => problem.rule)).toEqual(["not-simulated"]);
  });

  test("a fault strikes only where it is allowed, and a list of strikes gives exactly those", () => {
    const struck = (faults: string[], strikes: string[] | null) => {
      const kernel = new Kernel(7, { faults, strikes });
      kernel.calm = false;
      for (let n = 0; n < 200; n++) for (const fault of ["crash", "disk_full"]) kernel.strikes(fault, `write-${n}`, 0.1);
      return kernel.struck;
    };
    const crashes = struck(["crash"], null);
    expect(crashes.length).toBeGreaterThan(0);
    expect(struck([], null)).toEqual([]);
    expect(struck(["crash", "disk_full"], null).filter((id) => id.startsWith("crash@"))).toEqual(crashes);
    expect(struck(["crash", "disk_full"], crashes.slice(1))).toEqual(crashes.slice(1));
  });
});

describe("just sim", () => {
  const folder = mkdtempSync(join(tmpdir(), "inbox-sim-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const sim = (...args: string[]) => {
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "runner.ts"), ...args, "--quiet", "--traces", folder], { env: { ...process.env, TZ: "Asia/Tokyo" } });
    return { status: run.exitCode, out: `${run.stdout}${run.stderr}` };
  };

  test("a seed writes the same trace in every process, and the trace replays byte for byte", () => {
    const trace = join(folder, "seed-11.jsonl");
    expect(sim("--seed", "11", "--faults", "all").out).toContain("history ");
    const first = readFileSync(trace, "utf8");
    sim("--seed", "11", "--faults", "all");
    expect(readFileSync(trace, "utf8")).toBe(first);
    expect(sim("--replay", trace).out).toContain("byte for byte");
  }, 60_000);

  test("a trace that does not replay fails and names the first line that differs", () => {
    const trace = join(folder, "changed.jsonl");
    sim("--seed", "2");
    const lines = readFileSync(join(folder, "seed-2.jsonl"), "utf8").split("\n");
    lines[3] = JSON.stringify([0, "nobody", "did", "this"]);
    writeFileSync(trace, lines.join("\n"));
    const { status, out } = sim("--replay", trace);
    expect(out).toContain("first difference, line 4");
    expect(status).toBe(2);
  }, 60_000);
});
