import { spawn, spawnSync } from "node:child_process";

export type ExposureMode = "none" | "tailnet";

export type CommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

export type RunCommand = (command: string, args: string[]) => CommandResult;

export type ServeProcess = {
  stop: () => void;
};

export type StartServe = (
  command: string,
  args: string[],
) => Promise<ServeProcess>;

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
  startServe?: StartServe;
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

export async function createServerExposure(
  options: ServerExposureOptions,
): Promise<ServerExposure | null> {
  const env = options.env ?? process.env;
  if (getExposureMode(env) !== "tailnet") return null;

  const localTarget = localLoopbackTarget(options.localUrl, options.port);
  const publicPort = parseTailnetPort(env, options.port);
  const tailscaleBin = env.PLANNOTATOR_TAILSCALE_BIN || "tailscale";
  const runCommand = options.runCommand ?? runCommandSync;
  const startServe = options.startServe ?? startForegroundServe;
  const host = env.PLANNOTATOR_TAILNET_HOST
    ? normalizeTailnetHost(env.PLANNOTATOR_TAILNET_HOST)
    : readTailnetHost(tailscaleBin, runCommand);
  const url = buildTailnetUrl(host, publicPort);

  const serveProcess = await startServe(tailscaleBin, [
    "serve",
    "--yes",
    `--https=${publicPort}`,
    localTarget,
  ]);

  let cleaned = false;
  const removeLifecycleHandlers = () => {
    process.removeListener("exit", exitCleanup);
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    activeExposureCleanups.delete(cleanup);
    removeLifecycleHandlers();
    serveProcess.stop();
  };

  const exitCleanup = () => cleanup();
  process.once("exit", exitCleanup);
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

async function startForegroundServe(
  command: string,
  args: string[],
): Promise<ServeProcess> {
  const child = spawn(command, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stopping = false;
  let ready = false;
  let settled = false;
  let output = "";

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      stopping = true;
      child.kill("SIGINT");
      finish(new Error(`${command} ${args.join(" ")} did not become ready`));
    }, 10_000);

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) {
        reject(error);
        return;
      }
      ready = true;
      resolve();
    };

    const capture = (chunk: Buffer) => {
      if (!settled) {
        output += chunk.toString();
        if (
          output.includes("Available within your tailnet:") ||
          output.includes("Press Ctrl+C to exit.")
        ) {
          finish();
        }
      }
    };

    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.once("error", (error) => finish(error));
    child.once("exit", (code, signal) => {
      if (!ready) {
        const detail = output.trim() || `exit ${code ?? signal ?? "unknown"}`;
        finish(new Error(`${command} ${args.join(" ")} failed: ${detail}`));
      } else if (!stopping) {
        console.error(
          `[Plannotator] Warning: Tailnet exposure stopped unexpectedly (${code ?? signal ?? "unknown"})`,
        );
      }
    });
  });

  return {
    stop: () => {
      if (stopping) return;
      stopping = true;
      child.kill("SIGINT");
    },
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
