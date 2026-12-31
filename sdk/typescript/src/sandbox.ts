import path from "node:path";
import { callDaemon, resolveEndpoint } from "./client.js";
import { SandboxError } from "./errors.js";
import type { DiffResult, FileDiff, RunOptions, RunResult, SandboxOptions } from "./types.js";

interface WireRunResult {
  sandboxId: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  durationMs?: number;
  timedOut?: boolean;
  truncated?: boolean;
  warmHit?: boolean;
  warnings?: string[];
  fileDiffs?: FileDiff[];
}

interface WireDiffResult {
  sandboxId: string;
  files?: FileDiff[];
}

interface WireKillResult {
  sandboxId: string;
  killed?: boolean;
}

/** Map a Windows path to the path the WSL2 daemon sees. */
function windowsPathToWsl(workspace: string): string {
  const unc = /^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+\\(.*)$/i.exec(workspace);
  if (unc) {
    return "/" + unc[1].replace(/\\/g, "/");
  }
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(workspace);
  if (drive) {
    const rest = drive[2].replace(/\\/g, "/").replace(/^\/+/, "");
    return `/mnt/${drive[1].toLowerCase()}${rest ? `/${rest}` : ""}`;
  }
  return workspace.replace(/\\/g, "/");
}

function normalizeWorkspace(workspace: string, style: SandboxOptions["pathStyle"]): string {
  if (!workspace) {
    throw new SandboxError("INVALID_REQUEST", "workspace is required");
  }
  if (style === "posix") {
    return workspace;
  }
  if (process.platform !== "win32") {
    return path.resolve(workspace);
  }
  if (style === "windows") {
    const abs = path.win32.isAbsolute(workspace) ? workspace : path.resolve(workspace);
    return windowsPathToWsl(abs);
  }
  // auto on Windows: accept WSL-style POSIX paths as-is; translate drive/UNC paths.
  if (workspace.startsWith("/")) {
    return workspace;
  }
  const abs = path.win32.isAbsolute(workspace) ? workspace : path.resolve(workspace);
  return windowsPathToWsl(abs);
}

/**
 * Promise-based client for one ephemeral sandbox.
 *
 * const sb = new Sandbox({ workspace: process.cwd() });
 * const result = await sb.run("console.log('hello')");
 * await sb.kill(); // or await sb.commit() to copy winning changes back
 */
export class Sandbox {
  private readonly workspace: string;
  private readonly runtime: string;
  private readonly cwd: string;
  private readonly timeoutMs?: number;
  private readonly maxMemoryMiB?: number;
  private readonly maxCpuCores?: number;
  private readonly env?: Record<string, string>;
  private readonly endpoint: string;
  private readonly token?: string;
  private readonly requestTimeoutMs?: number;
  private sandboxId?: string;

  constructor(options: SandboxOptions) {
    this.workspace = normalizeWorkspace(options.workspace, options.pathStyle);
    this.runtime = options.runtime ?? "node";
    this.cwd = options.cwd ?? ".";
    this.timeoutMs = options.timeoutMs;
    this.maxMemoryMiB = options.maxMemoryMiB;
    this.maxCpuCores = options.maxCpuCores;
    this.env = options.env;
    this.endpoint = resolveEndpoint(options);
    this.token = options.token ?? process.env.SANDBOX_ENGINE_TOKEN;
    this.requestTimeoutMs = options.requestTimeoutMs;
  }

  /** Current daemon sandbox id, or undefined before the first run / after commit or kill. */
  get id(): string | undefined {
    return this.sandboxId;
  }

  /** Run code. The first call creates the sandbox; later calls continue in it. */
  run(code: string, options?: Omit<RunOptions, "code">): Promise<RunResult>;
  run(options: RunOptions): Promise<RunResult>;
  async run(input: string | RunOptions, options?: Omit<RunOptions, "code">): Promise<RunResult> {
    const opts: RunOptions = typeof input === "string" ? { ...options, code: input } : { ...input };
    if (typeof opts.code !== "string" || opts.code.length === 0) {
      throw new SandboxError("INVALID_REQUEST", "code is required");
    }

    const payload: Record<string, unknown> = {
      code: opts.code,
      runtime: opts.runtime ?? this.runtime,
      cwd: opts.cwd ?? this.cwd,
    };
    if (this.sandboxId) {
      payload.sandboxId = this.sandboxId;
    } else {
      payload.workspace = this.workspace;
    }

    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const maxMemoryMiB = opts.maxMemoryMiB ?? this.maxMemoryMiB;
    const maxCpuCores = opts.maxCpuCores ?? this.maxCpuCores;
    const env = { ...(this.env ?? {}), ...(opts.env ?? {}) };
    if (timeoutMs !== undefined) payload.timeoutMs = timeoutMs;
    if (maxMemoryMiB !== undefined) payload.maxMemoryMiB = maxMemoryMiB;
    if (maxCpuCores !== undefined) payload.maxCpuCores = maxCpuCores;
    if (Object.keys(env).length > 0) payload.env = env;

    const requestTimeout = this.requestTimeoutMs ?? Math.max(10_000, (timeoutMs ?? 5000) + 5000);
    const response = await callDaemon(this.endpoint, "RUN", payload, this.token, requestTimeout);
    const raw = response.payload as WireRunResult;
    if (!raw || typeof raw.sandboxId !== "string" || raw.sandboxId.length === 0) {
      throw new SandboxError("IO_ERROR", "RUN response is missing sandboxId", response.reqId);
    }
    this.sandboxId = raw.sandboxId;
    return {
      sandboxId: raw.sandboxId,
      stdout: raw.stdout ?? "",
      stderr: raw.stderr ?? "",
      exitCode: raw.exitCode ?? 0,
      durationMs: raw.durationMs ?? 0,
      timedOut: raw.timedOut ?? false,
      truncated: raw.truncated ?? false,
      warmHit: raw.warmHit ?? false,
      warnings: raw.warnings ?? [],
      fileDiffs: raw.fileDiffs ?? [],
    };
  }

  /** Inspect changed files without modifying the host workspace. */
  async diff(): Promise<DiffResult> {
    const sandboxId = this.requireSandbox("diff");
    const response = await callDaemon(
      this.endpoint,
      "GET_DIFF",
      { sandboxId },
      this.token,
      this.requestTimeoutMs ?? 30_000,
    );
    const raw = response.payload as WireDiffResult;
    return { sandboxId: raw.sandboxId, files: raw.files ?? [] };
  }

  /** Apply changed files, symlinks, modes, and directories to the host workspace and destroy the sandbox. */
  async commit(): Promise<DiffResult> {
    const sandboxId = this.requireSandbox("commit");
    const response = await callDaemon(
      this.endpoint,
      "COMMIT",
      { sandboxId },
      this.token,
      this.requestTimeoutMs ?? 30_000,
    );
    const raw = response.payload as WireDiffResult;
    this.sandboxId = undefined;
    return { sandboxId: raw.sandboxId, files: raw.files ?? [] };
  }

  /** Discard the sandbox and all of its writes. Safe to call more than once. */
  async kill(): Promise<void> {
    const sandboxId = this.sandboxId;
    if (!sandboxId) return;
    try {
      const response = await callDaemon(
        this.endpoint,
        "KILL",
        { sandboxId },
        this.token,
        this.requestTimeoutMs ?? 5000,
      );
      void (response.payload as WireKillResult);
      this.sandboxId = undefined;
    } catch (err) {
      if (err instanceof SandboxError && err.code === "NOT_FOUND") {
        this.sandboxId = undefined;
        return;
      }
      throw err;
    }
  }

  private requireSandbox(action: string): string {
    if (!this.sandboxId) {
      throw new SandboxError("INVALID_REQUEST", `cannot ${action}: no active sandbox; call run() first`);
    }
    return this.sandboxId;
  }
}
