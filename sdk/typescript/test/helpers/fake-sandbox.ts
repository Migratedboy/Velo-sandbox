import { SandboxError } from "../../src/errors.js";
import type { DaemonLike, PingInfo, PingStatus } from "../../src/mcp/daemon.js";
import { SessionStore } from "../../src/mcp/sessions.js";
import type { Policy, SandboxDefaults, SandboxFactory, SandboxLike, ToolContext, ToolExtra } from "../../src/mcp/types.js";
import type { DiffResult, RunOptions, RunResult, RunStreamOptions } from "../../src/types.js";

let sandboxCounter = 0;

export function makeRunResult(sandboxId: string, overrides: Partial<RunResult> = {}): RunResult {
  return {
    sandboxId,
    stdout: "ok\n",
    stderr: "",
    exitCode: 0,
    durationMs: 1,
    timedOut: false,
    truncated: false,
    warmHit: false,
    warnings: [],
    fileDiffs: [],
    ...overrides,
  };
}

export class FakeSandbox implements SandboxLike {
  id?: string;
  runCalls: RunOptions[] = [];
  runStreamCalls: RunStreamOptions[] = [];
  diffCalls = 0;
  commitCalls = 0;
  killCalls = 0;
  diffResult?: DiffResult;
  commitResult?: DiffResult;
  diffError?: Error;
  commitError?: Error;
  killError?: Error;
  onRunStream?: (options: RunStreamOptions, sandbox: FakeSandbox) => Promise<RunResult> | RunResult;
  onKill?: (sandbox: FakeSandbox) => void | Promise<void>;

  constructor(
    public readonly workspace: string,
    public readonly defaults: SandboxDefaults,
    initialId?: string,
  ) {
    this.id = initialId;
  }

  private ensureId(): string {
    if (!this.id) {
      sandboxCounter += 1;
      this.id = `fake-sb-${sandboxCounter}`;
    }
    return this.id;
  }

  private requireId(action: string): string {
    if (!this.id) throw new SandboxError("INVALID_REQUEST", `cannot ${action}: no active sandbox`);
    return this.id;
  }

  private async invokeRun(options: RunOptions): Promise<RunResult> {
    if (this.onRunStream) return await this.onRunStream(options as RunStreamOptions, this);
    const id = this.ensureId();
    (options as RunStreamOptions).onStdout?.("ok\n");
    return makeRunResult(id);
  }

  async run(options: RunOptions): Promise<RunResult> {
    this.runCalls.push(options);
    return await this.invokeRun(options);
  }

  async runStream(options: RunStreamOptions): Promise<RunResult> {
    this.runStreamCalls.push(options);
    return await this.invokeRun(options);
  }

  async diff(): Promise<DiffResult> {
    this.diffCalls += 1;
    if (this.diffError) throw this.diffError;
    const id = this.requireId("diff");
    return this.diffResult ?? { sandboxId: id, files: [] };
  }

  async commit(): Promise<DiffResult> {
    this.commitCalls += 1;
    if (this.commitError) {
      if (this.commitError instanceof SandboxError && this.commitError.code === "NOT_FOUND") this.id = undefined;
      throw this.commitError;
    }
    const id = this.requireId("commit");
    this.id = undefined;
    return this.commitResult ?? { sandboxId: id, files: [] };
  }

  async kill(): Promise<void> {
    this.killCalls += 1;
    if (this.onKill) await this.onKill(this);
    if (this.killError) {
      if (this.killError instanceof SandboxError && this.killError.code === "NOT_FOUND") {
        this.id = undefined;
        return;
      }
      throw this.killError;
    }
    this.id = undefined;
  }
}

export interface SandboxTracking {
  created: FakeSandbox[];
  factory: SandboxFactory;
}

export function makeSandboxTracking(initialIdPrefix?: string): SandboxTracking {
  const created: FakeSandbox[] = [];
  let seq = 0;
  const factory: SandboxFactory = (workspace, defaults) => {
    seq += 1;
    const sandbox = new FakeSandbox(workspace, defaults, initialIdPrefix ? `${initialIdPrefix}-${seq}` : undefined);
    created.push(sandbox);
    return sandbox;
  };
  return { created, factory };
}

export interface TestDaemon extends DaemonLike {
  stopCalls: number;
  pingImpl?: () => Promise<PingStatus>;
  defaultPing: PingInfo;
}

export function defaultPing(overrides: Partial<PingInfo> = {}): PingInfo {
  return {
    version: "0.2.0",
    platform: "linux",
    protocol: "sandbox-engine/1",
    capabilities: ["run", "diff", "commit", "kill", "volumes", "secrets", "network-allow", "streaming", "runtimes"],
    runtimes: [
      { name: "node", available: true },
      { name: "python", available: true },
      { name: "bash", available: true },
      { name: "ruby", available: false },
    ],
    ...overrides,
  };
}

export function makeTestDaemon(overrides: Partial<PingInfo> = {}): TestDaemon {
  const daemon: TestDaemon = {
    stopCalls: 0,
    defaultPing: defaultPing(overrides),
    async ping(): Promise<PingStatus> {
      if (this.pingImpl) return await this.pingImpl();
      return { ping: this.defaultPing, startedByServer: false };
    },
    async stop(): Promise<void> {
      this.stopCalls += 1;
    },
  };
  return daemon;
}

export function makeContext(options: {
  root: string;
  policy?: Partial<Policy>;
  daemon?: DaemonLike;
  factory?: SandboxFactory;
}): { context: ToolContext; tracking: SandboxTracking; sessions: SessionStore } {
  const tracking = options.factory ? { created: [], factory: options.factory } : makeSandboxTracking();
  const policy: Policy = {
    roots: [options.root],
    readOnly: false,
    allowNetwork: false,
    allowVolume: false,
    autoStart: false,
    autoStartIdleTTL: 600,
    endpoint: "tcp://127.0.0.1:1",
    maxResultBytes: 1048576,
    progressIntervalMs: 100,
    ...options.policy,
  };
  const sessions = new SessionStore();
  const context: ToolContext = {
    policy,
    sessions,
    daemon: options.daemon ?? makeTestDaemon(),
    createSandbox: options.factory ?? tracking.factory,
  };
  return { context, tracking, sessions };
}

export function makeExtra(overrides: Partial<ToolExtra> = {}): ToolExtra {
  return { requestId: 1, ...overrides };
}
