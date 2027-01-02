import type { FileDiff, RunResult } from "../types.js";

export interface TestTarget {
  /** POSIX-style path relative to the workspace. */
  path: string;
}

export interface ShardPlan {
  index: number;
  total: number;
  targets: string[];
}

export interface ShardError {
  code: string;
  message: string;
}

export interface ShardResult {
  index: number;
  total: number;
  targets: string[];
  resolvedCommand: string[];
  skipped: boolean;
  cancelled: boolean;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  warmHit: boolean;
  stdout: string;
  stderr: string;
  warnings: string[];
  fileDiffs: FileDiff[];
  error?: ShardError;
}

export interface TestReport {
  schemaVersion: 1;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  workspace: string;
  runtime: string;
  cwd: string;
  shards: number;
  command: string[];
  targets: string[];
  shardResults: ShardResult[];
}

export type ReporterKind = "text" | "json" | "junit";

export interface ExecuteShardRequest {
  plan: ShardPlan;
  argv: string[];
  env: Record<string, string>;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  signal: AbortSignal;
}

export type ExecuteShardFn = (request: ExecuteShardRequest) => Promise<RunResult>;

export interface RunTestSuiteOptions {
  workspace: string;
  runtime: string;
  cwd: string;
  shards: number;
  maxParallel?: number;
  command: string[];
  targets: string[];
  shell: boolean;
  noTargets: boolean;
  timeoutMs: number;
  env: Record<string, string>;
  reporter: ReporterKind;
  quiet: boolean;
  failFast: boolean;
  retry?: number;
  streamOutput?: boolean;
  executeShard: ExecuteShardFn;
  onShardOutput?: (index: number, total: number, stream: "stdout" | "stderr", chunk: string) => void;
  signal?: AbortSignal;
}

export interface TestPlanDocument {
  schemaVersion: 1;
  shards: number;
  targets: string[];
  plans: ShardPlan[];
}
