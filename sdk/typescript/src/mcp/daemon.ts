import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { callDaemon, parseEndpoint } from "../client.js";
import { SandboxError } from "../errors.js";
import { VERSION } from "../version.js";
import { McpToolError } from "./policy.js";
import type { Policy } from "./types.js";

export interface RuntimeInfo {
  name: string;
  available: boolean;
}

export interface PingInfo {
  version?: string;
  platform?: string;
  protocol?: string;
  capabilities?: string[];
  runtimes?: RuntimeInfo[] | null;
}

export interface PingStatus {
  ping: PingInfo;
  startedByServer: boolean;
}

export interface DaemonLike {
  ping(): Promise<PingStatus>;
  stop(): Promise<void>;
}

export function isLocalEndpoint(endpoint: string): boolean {
  try {
    const parsed = parseEndpoint(endpoint);
    if (parsed.kind === "unix") return true;
    return parsed.host === "127.0.0.1" || parsed.host === "localhost" || parsed.host === "::1";
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface DaemonOptions {
  autoStart: boolean;
  autoStartIdleTTL: number;
  daemonBin?: string;
}

export class DaemonController implements DaemonLike {
  private child: ChildProcess | undefined;
  private startedByServer = false;
  private startError: Error | undefined;
  private childExited = false;
  private readonly logTail: string[] = [];
  private readonly log: (line: string) => void;
  private readonly spawnImpl: typeof spawn;

  constructor(
    private readonly endpoint: string,
    private readonly token: string | undefined,
    private readonly options: DaemonOptions,
    log?: (line: string) => void,
    spawnImpl?: typeof spawn,
  ) {
    this.log = log ?? ((line) => process.stderr.write(line + "\n"));
    this.spawnImpl = spawnImpl ?? spawn;
  }

  private remember(line: string): void {
    const clean = line.replace(/\s+$/, "");
    if (!clean) return;
    if (this.token && clean.includes(this.token)) return;
    this.logTail.push(clean);
    if (this.logTail.length > 20) this.logTail.shift();
    this.log(`sandbox-mcp: daemon: ${clean}`);
  }

  private async rawPing(timeoutMs: number): Promise<PingInfo> {
    const response = await callDaemon(this.endpoint, "PING", {}, this.token, timeoutMs);
    return (response.payload ?? {}) as PingInfo;
  }

  private checkProtocol(ping: PingInfo): void {
    if (typeof ping.protocol === "string" && ping.protocol !== "sandbox-engine/1") {
      throw new McpToolError(
        "DAEMON_INCOMPATIBLE",
        `daemon protocol ${ping.protocol} is not compatible with this client (expected sandbox-engine/1); update sandboxd and the CLI together`,
      );
    }
    if (typeof ping.version === "string" && ping.version !== VERSION) {
      this.log(`sandbox-mcp: warning: CLI version ${VERSION} differs from daemon version ${ping.version}`);
    }
  }

  async ping(): Promise<PingStatus> {
    try {
      const ping = await this.rawPing(1500);
      this.checkProtocol(ping);
      return { ping, startedByServer: this.startedByServer };
    } catch (err) {
      if (err instanceof McpToolError) throw err;
      if (err instanceof SandboxError) {
        if (err.code === "UNAUTHORIZED") {
          throw new McpToolError("UNAUTHORIZED", "daemon rejected the auth token; check SANDBOX_ENGINE_TOKEN or --token");
        }
        if (err.code === "TIMEOUT") {
          // fall through to auto-start handling only when unreachable
        }
        return await this.handleUnreachable(err);
      }
      throw err;
    }
  }

  private async handleUnreachable(err: unknown): Promise<PingStatus> {
    const detail = err instanceof Error ? err.message : String(err);
    if (!this.options.autoStart) {
      throw new McpToolError("DAEMON_UNAVAILABLE", this.unavailableMessage(detail));
    }
    if (!isLocalEndpoint(this.endpoint)) {
      throw new McpToolError("DAEMON_UNAVAILABLE", `auto-start is allowed only for local endpoints; ${this.endpoint} is not local. ${detail}`);
    }
    return await this.startAndWait();
  }

  private unavailableMessage(detail: string): string {
    const hint =
      isLocalEndpoint(this.endpoint) || !this.endpoint.includes("://")
        ? "Start it with: sandboxd serve --listen <endpoint> --token <token>, or start sandbox-mcp with --auto-start."
        : "Check the endpoint and network, or start sandboxd there.";
    const windows = process.platform === "win32" ? " On Windows, pass --daemon-bin pointing to the Windows sandboxd.exe launcher." : "";
    return `cannot reach sandboxd at ${this.endpoint} (${detail}). ${hint}${windows}`;
  }

  private daemonBinary(): string {
    const configured = this.options.daemonBin ?? process.env.SANDBOX_ENGINE_DAEMON;
    if (configured && configured.trim()) return configured;
    return process.platform === "win32" ? "sandboxd.exe" : "sandboxd";
  }

  private startPromise: Promise<PingStatus> | undefined;

  private startAndWait(): Promise<PingStatus> {
    if (this.startPromise) return this.startPromise;
    const promise = this.doStartAndWait();
    this.startPromise = promise;
    void promise.finally(() => {
      if (this.startPromise === promise) this.startPromise = undefined;
    }).catch(() => undefined);
    return promise;
  }

  private async doStartAndWait(): Promise<PingStatus> {
    const bin = this.daemonBinary();
    const args = ["serve", "--listen", this.endpoint, "--idle-ttl", String(this.options.autoStartIdleTTL)];
    this.log(`sandbox-mcp: auto-starting daemon: ${bin} serve --listen ${this.endpoint} --idle-ttl ${this.options.autoStartIdleTTL}`);
    this.childExited = false;
    this.startError = undefined;
    let child: ChildProcess;
    try {
      child = this.spawnImpl(bin, args, {
        env: { ...process.env, ...(this.token ? { SANDBOX_ENGINE_TOKEN: this.token } : {}) },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      throw new McpToolError("DAEMON_UNAVAILABLE", this.unavailableMessage(err instanceof Error ? err.message : String(err)));
    }
    this.child = child;
    this.startedByServer = true;
    const forward = (chunk: Buffer): void => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) this.remember(line);
    };
    child.stdout?.on("data", forward);
    child.stderr?.on("data", forward);
    child.on("error", (err) => {
      this.startError = err;
      this.childExited = true;
    });
    child.on("exit", (code, signal) => {
      this.childExited = true;
      this.remember(`daemon exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
      if (this.child === child) {
        this.startedByServer = false;
        this.child = undefined;
      }
    });

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (!this.startError && !this.childExited) {
        try {
          const ping = await this.rawPing(500);
          this.checkProtocol(ping);
          const owned = this.startedByServer && !this.childExited && this.child === child;
          if (!owned) {
            this.startedByServer = false;
            if (this.child === child && this.childExited) this.child = undefined;
          }
          return { ping, startedByServer: owned };
        } catch (err) {
          if (err instanceof McpToolError) {
            await this.stop();
            throw err;
          }
        }
      }
      // Readiness race: another daemon may have won the socket or port.
      try {
        const ping = await this.rawPing(500);
        this.checkProtocol(ping);
        if (this.childExited || this.startError || this.child !== child) {
          this.startedByServer = false;
          this.child = undefined;
        }
        return { ping, startedByServer: this.startedByServer };
      } catch (err) {
        if (err instanceof McpToolError) {
          await this.stop();
          throw err;
        }
        const startError = this.startError as Error | undefined;
        if (startError) {
          this.startedByServer = false;
          this.child = undefined;
          throw new McpToolError("DAEMON_UNAVAILABLE", this.unavailableMessage(this.withTail(startError.message)));
        }
        if (this.childExited) {
          this.startedByServer = false;
          this.child = undefined;
          throw new McpToolError("DAEMON_UNAVAILABLE", this.unavailableMessage(this.withTail("daemon exited before it became ready")));
        }
      }
      await delay(50);
    }
    await this.stop();
    throw new McpToolError("DAEMON_UNAVAILABLE", this.unavailableMessage(this.withTail("timed out waiting for daemon PING")));
  }

  private withTail(message: string): string {
    if (this.logTail.length === 0) return message;
    return `${message}; daemon log: ${this.logTail.slice(-5).join(" | ")}`;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child || !this.startedByServer) return;
    this.startedByServer = false;
    this.child = undefined;
    if (this.childExited) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        finish();
      }, 3000);
      child.once("exit", finish);
      if (process.platform === "win32" && child.pid) {
        try {
          execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            finish();
          }
        }
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          finish();
        }
      }
    });
  }
}

export function createDefaultDaemon(policy: Policy, log?: (line: string) => void): DaemonController {
  return new DaemonController(policy.endpoint, policy.token, policy, log);
}
