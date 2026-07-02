import { spawnSync } from "node:child_process";

export type ExposureMode = "none" | "tailnet";

export type CommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

export type RunCommand = (command: string, args: string[]) => CommandResult;

export type ServerExposure = {
  kind: "tailnet";
  url: string;
  cleanup: () => void;
};

const activeExposureCleanups = new Set<() => void>();

export function cleanupServerExposures(): void {
  for (const cleanup of Array.from(activeExposureCleanups)) {
    cleanup();
  }
}

type ServerExposureOptions = {
  localUrl: string;
  port: number;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  runCommand?: RunCommand;
};

export function getExposureMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): ExposureMode {
  const raw = env.PLANNOTATOR_EXPOSE?.trim().toLowerCase();
  if (!raw || raw === "none" || raw === "off" || raw === "disabled" || raw === "0") {
    return "none";
  }
  if (raw === "tailnet" || raw === "tailscale") {
    return "tailnet";
  }
  console.error(`[Plannotator] Warning: Invalid PLANNOTATOR_EXPOSE "${raw}", ignoring`);
  return "none";
}

export function parseTailnetPort(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  defaultPort: number,
): number {
  const raw = env.PLANNOTATOR_TAILNET_PORT;
  if (!raw) return defaultPort;
  const parsed = Number(raw);
  if (!validPort(parsed)) {
    throw new Error(`Invalid PLANNOTATOR_TAILNET_PORT: ${raw}`);
  }
  return parsed;
}

export function parseTailnetHostFromStatusJson(json: string): string {
  const parsed = JSON.parse(json) as { Self?: { DNSName?: unknown } };
  const value = parsed.Self?.DNSName;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Could not find Self.DNSName in tailscale status output");
  }
  const host = normalizeTailnetHost(value);
  if (!host) throw new Error("Could not parse Tailnet host");
  return host;
}

export function buildTailnetUrl(host: string, port: number): string {
  const normalized = normalizeTailnetHost(host);
  if (!normalized) throw new Error("Tailnet host is required");
  if (!validPort(port)) throw new Error(`Invalid Tailnet port: ${port}`);
  return `https://${normalized}:${port}/`;
}

export function createServerExposure(
  options: ServerExposureOptions,
): ServerExposure | null {
  const env = options.env ?? process.env;
  if (getExposureMode(env) !== "tailnet") return null;

  const localTarget = localLoopbackTarget(options.localUrl, options.port);
  const publicPort = parseTailnetPort(env, options.port);
  const tailscaleBin = env.PLANNOTATOR_TAILSCALE_BIN || "tailscale";
  const runCommand = options.runCommand ?? runCommandSync;
  const host = env.PLANNOTATOR_TAILNET_HOST
    ? normalizeTailnetHost(env.PLANNOTATOR_TAILNET_HOST)
    : readTailnetHost(tailscaleBin, runCommand);
  const url = buildTailnetUrl(host, publicPort);

  runChecked(runCommand, tailscaleBin, [
    "serve",
    "--bg",
    `--https=${publicPort}`,
    localTarget,
  ]);

  let cleaned = false;
  const removeLifecycleHandlers = () => {
    process.removeListener("exit", exitCleanup);
    process.removeListener("SIGINT", signalCleanup);
    process.removeListener("SIGTERM", signalCleanup);
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    activeExposureCleanups.delete(cleanup);
    removeLifecycleHandlers();
    const result = runCommand(tailscaleBin, [
      "serve",
      `--https=${publicPort}`,
      "off",
    ]);
    if (result.error || result.status !== 0) {
      const detail = result.error?.message || result.stderr || result.status;
      console.error(`[Plannotator] Warning: failed to clean up Tailnet exposure: ${detail}`);
    }
  };

  const exitCleanup = () => cleanup();
  const signalCleanup = () => cleanup();
  process.once("exit", exitCleanup);
  process.prependOnceListener("SIGINT", signalCleanup);
  process.prependOnceListener("SIGTERM", signalCleanup);
  activeExposureCleanups.add(cleanup);

  return {
    kind: "tailnet",
    url,
    cleanup,
  };
}

function readTailnetHost(tailscaleBin: string, runCommand: RunCommand): string {
  const result = runChecked(runCommand, tailscaleBin, ["status", "--json"]);
  return parseTailnetHostFromStatusJson(result.stdout);
}

function runChecked(
  runCommand: RunCommand,
  command: string,
  args: string[],
): CommandResult {
  const result = runCommand(command, args);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.status}`);
  }
  return result;
}

function runCommandSync(command: string, args: string[]): CommandResult {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    ...(result.error instanceof Error ? { error: result.error } : {}),
  };
}

function localLoopbackTarget(localUrl: string, port: number): string {
  try {
    const parsed = new URL(localUrl);
    return `${parsed.protocol}//127.0.0.1:${parsed.port || port}`;
  } catch {
    return `http://127.0.0.1:${port}`;
  }
}

function normalizeTailnetHost(value: string): string {
  const trimmed = value.trim();
  const withoutProtocol = trimmed.replace(/^https?:\/\//i, "");
  return withoutProtocol.replace(/\/.*$/g, "").replace(/\.$/g, "");
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port < 65536;
}
