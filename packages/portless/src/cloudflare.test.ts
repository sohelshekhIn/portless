import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  buildCloudflaredArgs,
  ensureCloudflaredAvailable,
  extractCloudflareUrl,
  startCloudflare,
  stopCloudflareProcess,
  type CloudflareCommandRunner,
  type CloudflareChildProcess,
  type CloudflareSpawner,
} from "./cloudflare.js";

class MockCloudflareChild extends EventEmitter {
  pid = 12345;
  stdout = new PassThrough();
  stderr = new PassThrough();
  killedWith: NodeJS.Signals | undefined;

  kill(signal?: NodeJS.Signals): boolean {
    this.killedWith = signal;
    return true;
  }
}

function createSpawner(child: MockCloudflareChild, calls: string[][] = []): CloudflareSpawner {
  return (args: string[]) => {
    calls.push(args);
    return child as unknown as CloudflareChildProcess;
  };
}

describe("cloudflare", () => {
  describe("ensureCloudflaredAvailable", () => {
    it("checks the cloudflared CLI version", () => {
      const calls: string[][] = [];
      const runner: CloudflareCommandRunner = (args) => {
        calls.push(args);
        return { status: 0, stdout: "cloudflared version 2024.1.0", stderr: "" };
      };

      expect(() => ensureCloudflaredAvailable(runner)).not.toThrow();
      expect(calls).toEqual([["--version"]]);
    });

    it("throws an install hint when the cloudflared CLI is missing", () => {
      const error = Object.assign(new Error("spawn cloudflared ENOENT"), { code: "ENOENT" });
      const runner: CloudflareCommandRunner = () => ({
        status: null,
        stdout: "",
        stderr: "",
        error,
      });

      expect(() => ensureCloudflaredAvailable(runner)).toThrow("cloudflared CLI not found");
    });

    it("throws command output when the version check fails", () => {
      const runner: CloudflareCommandRunner = () => ({
        status: 1,
        stdout: "",
        stderr: "permission denied",
      });

      expect(() => ensureCloudflaredAvailable(runner)).toThrow("permission denied");
    });
  });

  describe("buildCloudflaredArgs", () => {
    it("forwards HTTP traffic to the local app port over HTTP/2", () => {
      expect(buildCloudflaredArgs(4123)).toEqual([
        "tunnel",
        "--protocol",
        "http2",
        "--url",
        "http://127.0.0.1:4123",
      ]);
    });

    it("sets the upstream HTTP host header when requested", () => {
      expect(buildCloudflaredArgs(4123, "myapp.localhost")).toEqual([
        "tunnel",
        "--protocol",
        "http2",
        "--url",
        "http://127.0.0.1:4123",
        "--http-host-header",
        "myapp.localhost",
      ]);
    });
  });

  describe("extractCloudflareUrl", () => {
    it("extracts the public URL from cloudflared stderr", () => {
      const output =
        "2024-01-01T00:00:00Z INF |  https://abc-123.trycloudflare.com                                  |\n";
      expect(extractCloudflareUrl(output)).toBe("https://abc-123.trycloudflare.com");
    });

    it("extracts the URL when mixed with other log lines", () => {
      const output = [
        "INF Thank you for trying Cloudflare Tunnel.",
        "INF +--------------------------------------------------------------------------------------------+",
        "INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |",
        "INF |  https://random-words-here.trycloudflare.com                                               |",
        "INF +--------------------------------------------------------------------------------------------+",
      ].join("\n");
      expect(extractCloudflareUrl(output)).toBe("https://random-words-here.trycloudflare.com");
    });

    it("returns null when no quick tunnel URL is present", () => {
      expect(extractCloudflareUrl("INF Starting metrics server")).toBeNull();
    });
  });

  describe("startCloudflare", () => {
    it("spawns cloudflared and resolves with the public URL", async () => {
      const child = new MockCloudflareChild();
      const calls: string[][] = [];
      const promise = startCloudflare(4123, {
        httpHostHeader: "myapp.localhost",
        spawner: createSpawner(child, calls),
        timeoutMs: 1000,
      });

      child.stderr.write(
        "|  https://abc-123.trycloudflare.com                                  |\n"
      );

      await expect(promise).resolves.toMatchObject({
        url: "https://abc-123.trycloudflare.com",
        pid: 12345,
      });
      expect(calls).toEqual([
        [
          "tunnel",
          "--protocol",
          "http2",
          "--url",
          "http://127.0.0.1:4123",
          "--http-host-header",
          "myapp.localhost",
        ],
      ]);
    });

    it("notifies when cloudflared exits after startup", async () => {
      const child = new MockCloudflareChild();
      const exits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
      const promise = startCloudflare(4123, {
        onExit: (code, signal) => exits.push({ code, signal }),
        spawner: createSpawner(child),
        timeoutMs: 1000,
      });

      child.stderr.write("https://abc-123.trycloudflare.com\n");

      await expect(promise).resolves.toMatchObject({
        url: "https://abc-123.trycloudflare.com",
      });
      child.emit("exit", 0, null);
      expect(exits).toEqual([{ code: 0, signal: null }]);
    });

    it("throws an install hint when the cloudflared CLI is missing", async () => {
      const error = Object.assign(new Error("spawn cloudflared ENOENT"), { code: "ENOENT" });
      const spawner: CloudflareSpawner = () => {
        throw error;
      };

      await expect(startCloudflare(4123, { spawner })).rejects.toThrow("cloudflared CLI not found");
    });

    it("throws a config hint when cloudflared exits mentioning config.yaml", async () => {
      const child = new MockCloudflareChild();
      const promise = startCloudflare(4123, {
        spawner: createSpawner(child),
        timeoutMs: 1000,
      });

      child.stderr.write("Cannot create Quick Tunnel with config.yaml present\n");
      child.emit("exit", 1, null);

      await expect(promise).rejects.toThrow("local config file is present");
    });

    it("kills cloudflared when no public URL appears before the timeout", async () => {
      const child = new MockCloudflareChild();
      const promise = startCloudflare(4123, {
        spawner: createSpawner(child),
        timeoutMs: 1,
      });

      await expect(promise).rejects.toThrow("Timed out waiting for cloudflared");
      expect(child.killedWith).toBe("SIGTERM");
    });
  });

  describe("stopCloudflareProcess", () => {
    it("terminates the child process", () => {
      const child = new MockCloudflareChild();
      stopCloudflareProcess(child as unknown as CloudflareChildProcess);
      expect(child.killedWith).toBe("SIGTERM");
    });
  });
});
