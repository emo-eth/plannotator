#!/usr/bin/env node
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(path.dirname(__filename), "..");
const sourceEntry = path.join(repoRoot, "apps", "hook", "server", "index.ts");
const childArgs = process.argv.slice(2);
const exposeIdx = childArgs.indexOf("--expose");
const cliExpose = exposeIdx !== -1 ? childArgs[exposeIdx + 1] : "";
const envExpose = process.env.PLANNOTATOR_EXPOSE || "";
const tailnetRequested = [cliExpose, envExpose].some((value) =>
  /^(tailnet|tailscale)$/i.test(value || ""),
);

if (!fs.existsSync(sourceEntry)) {
  console.error(`Could not find Plannotator source entry at ${sourceEntry}`);
  process.exit(1);
}

const child = childProcess.spawn("bun", [sourceEntry, ...childArgs], {
  cwd: process.cwd(),
  stdio: ["inherit", "pipe", "pipe"],
});

let tailnetPort = tailnetRequested
  ? process.env.PLANNOTATOR_TAILNET_PORT || process.env.PLANNOTATOR_PORT || ""
  : "";
let cleaned = false;

function captureTailnetPort(chunk) {
  const text = chunk.toString();
  const match = text.match(/https:\/\/[^\s/:]+\.ts\.net:(\d+)\//);
  if (match) tailnetPort = match[1];
}

function cleanupTailnetServe() {
  if (cleaned || !tailnetPort) return;
  cleaned = true;
  childProcess.spawnSync("tailscale", ["serve", `--https=${tailnetPort}`, "off"], {
    stdio: "ignore",
  });
}

child.stdout.on("data", (chunk) => {
  captureTailnetPort(chunk);
  process.stdout.write(chunk);
});

child.stderr.on("data", (chunk) => {
  captureTailnetPort(chunk);
  process.stderr.write(chunk);
});

child.once("error", (error) => {
  console.error(error.message);
  process.exit(1);
});

for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => {
    cleanupTailnetServe();
    child.kill(signal);
    process.exit(exitCode);
  });
}

child.once("exit", (code, signal) => {
  cleanupTailnetServe();
  if (signal === "SIGINT") process.exit(130);
  if (signal === "SIGTERM") process.exit(143);
  process.exit(typeof code === "number" ? code : 1);
});
