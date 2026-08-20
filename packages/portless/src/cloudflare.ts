import { spawn, spawnSync } from "node:child_process";

const CLOUDFLARED_BINARY = "cloudflared";
const CLOUDFLARE_START_TIMEOUT_MS = 30_000;
const CLOUDFLARE_COMMAND_TIMEOUT_MS = 10_000;
const OUTPUT_BUFFER_LIMIT = 16_384;
const QUICK_TUNNEL_URL_REGEX = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

export interface CloudflareChildProcess {
  pid?: number;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export type CloudflareSpawner = (args: string[]) => CloudflareChildProcess;

interface CloudflareCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CloudflareCommandRunner = (args: string[]) => CloudflareCommandResult;

export interface StartCloudflareOptions {
  httpHostHeader?: string;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  spawner?: CloudflareSpawner;
  timeoutMs?: number;
}

export interface StartedCloudflare {
  url: string;
  pid?: number;
  child: CloudflareChildProcess;
}

function defaultSpawner(args: string[]): CloudflareChildProcess {
  return spawn(CLOUDFLARED_BINARY, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }) as CloudflareChildProcess;
}

function defaultRunner(args: string[]): CloudflareCommandResult {
  const result = spawnSync(CLOUDFLARED_BINARY, args, {
    encoding: "utf-8",
    killSignal: "SIGKILL",
    timeout: CLOUDFLARE_COMMAND_TIMEOUT_MS,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error } : {}),
  };
}

function normalizeSpace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function formatSpawnError(error: Error): Error {
  const errno = error as NodeJS.ErrnoException;
  if (errno.code === "ENOENT") {
    return new Error(
      "cloudflared CLI not found. Install cloudflared (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and ensure `cloudflared` is on PATH."
    );
  }
  return new Error(`Failed to start cloudflared: ${error.message}`);
}

function formatOutputError(output: string): Error {
  const details = normalizeSpace(output);
  const lower = details.toLowerCase();
  if (lower.includes("config.yaml") || lower.includes("config.yml")) {
    return new Error(
      "cloudflared could not start a Quick Tunnel because a local config file is present. Rename or move ~/.cloudflared/config.yml, then run portless again."
    );
  }
  return new Error(
    `Failed to start Cloudflare tunnel: ${details || "cloudflared exited before printing a public URL"}`
  );
}

export function ensureCloudflaredAvailable(runner: CloudflareCommandRunner = defaultRunner): void {
  const result = runner(["--version"]);
  if (result.error) {
    throw formatSpawnError(result.error);
  }
  if (result.status !== 0) {
    const details = normalizeSpace(result.stderr || result.stdout);
    throw new Error(
      `Failed to check cloudflared version: ${details || "unknown cloudflared error"}`
    );
  }
}

export function extractCloudflareUrl(output: string): string | null {
  const match = QUICK_TUNNEL_URL_REGEX.exec(output);
  if (!match) return null;
  try {
    return new URL(match[0]).toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function buildCloudflaredArgs(localPort: number, httpHostHeader?: string): string[] {
  // Prefer HTTP/2 over the default QUIC transport. QUIC needs large UDP
  // receive buffers and can fail in constrained environments (containers,
  // CI) with "control stream encountered a failure while serving".
  const args = ["tunnel", "--protocol", "http2", "--url", `http://127.0.0.1:${localPort}`];
  if (httpHostHeader) {
    args.push("--http-host-header", httpHostHeader);
  }
  return args;
}

export function startCloudflare(
  localPort: number,
  options: StartCloudflareOptions = {}
): Promise<StartedCloudflare> {
  const spawner = options.spawner ?? defaultSpawner;
  const timeoutMs = options.timeoutMs ?? CLOUDFLARE_START_TIMEOUT_MS;
  const args = buildCloudflaredArgs(localPort, options.httpHostHeader);

  let child: CloudflareChildProcess;
  try {
    child = spawner(args);
  } catch (err: unknown) {
    return Promise.reject(formatSpawnError(err instanceof Error ? err : new Error(String(err))));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let started = false;
    let output = "";

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const appendOutput = (chunk: Buffer | string) => {
      if (settled) return;
      output += chunk.toString();
      if (output.length > OUTPUT_BUFFER_LIMIT) {
        output = output.slice(-OUTPUT_BUFFER_LIMIT);
      }
      const url = extractCloudflareUrl(output);
      if (url) {
        settle(() => {
          started = true;
          resolve({ url, pid: child.pid, child });
        });
      }
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // non-fatal
      }
      settle(() =>
        reject(
          new Error(
            "Timed out waiting for cloudflared to print a public URL. Check that cloudflared can connect to Cloudflare."
          )
        )
      );
    }, timeoutMs);

    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);
    child.on("error", (err) => {
      settle(() => reject(formatSpawnError(err)));
    });
    child.on("exit", (code, signal) => {
      if (settled) {
        if (started) options.onExit?.(code, signal);
        return;
      }
      settle(() => {
        const suffix = signal ? ` (signal ${signal})` : code !== null ? ` (exit ${code})` : "";
        const error = formatOutputError(output);
        reject(new Error(`${error.message}${suffix}`));
      });
    });
  });
}

export function stopCloudflareProcess(child: CloudflareChildProcess | undefined): void {
  if (!child) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // Best-effort cleanup.
  }
}

export function stopCloudflare(route: { cloudflarePid?: number }): void {
  if (!route.cloudflarePid) return;
  try {
    process.kill(route.cloudflarePid, "SIGTERM");
  } catch {
    // Process may already be gone, or may belong to another user.
  }
}
