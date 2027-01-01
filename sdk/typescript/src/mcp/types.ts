import type { DiffResult, RunOptions, RunResult, RunStreamOptions } from "../types.js";
import type { DaemonLike } from "./daemon.js";
import type { SessionStore } from "./sessions.js";

export interface SandboxLike {
  readonly id?: string;
  run(options: RunOptions): Promise<RunResult>;
  runStream(options: RunStreamOptions): Promise<RunResult>;
  diff(): Promise<DiffResult>;
  commit(): Promise<DiffResult>;
  kill(): Promise<void>;
}

export interface SandboxDefaults {
  runtime?: string;
  cwd?: string;
  timeoutMs?: number;
  maxMemoryMiB?: number;
  maxCpuCores?: number;
}

export type SandboxFactory = (workspace: string, defaults: SandboxDefaults) => SandboxLike;

export interface Policy {
  roots: string[];
  readOnly: boolean;
  allowNetwork: boolean;
  allowVolume: boolean;
  autoStart: boolean;
  autoStartIdleTTL: number;
  daemonBin?: string;
  endpoint: string;
  token?: string;
  maxResultBytes: number;
  progressIntervalMs: number;
  platform?: NodeJS.Platform;
}

export interface NotificationSender {
  (notification: { method: string; params?: Record<string, unknown> }): Promise<void>;
}

export interface ToolExtra {
  signal?: AbortSignal;
  requestId?: string | number;
  sendNotification?: NotificationSender;
  _meta?: { progressToken?: string | number };
}

export interface ToolContext {
  policy: Policy;
  sessions: SessionStore;
  daemon: DaemonLike;
  createSandbox: SandboxFactory;
}
