export type RuntimeName = "node" | "python" | "bash" | (string & {});

export type ChangeKind = "added" | "modified" | "deleted";
export type EntryKind = "file" | "symlink" | "directory";
export interface FileDiff {
  path: string;
  change: ChangeKind;
  /** Entry type. Defaults to "file" for older daemons. */
  kind?: EntryKind;
  /** Permission bits as octal text, for example "0644" or "0755". */
  mode?: string;
  size?: number;
  /** Symlink destination for kind "symlink". */
  target?: string;
  /** UTF-8 text content for regular files. */
  content?: string;
  /** Base64 raw bytes for binary regular files within the content limit. */
  contentBase64?: string;
  contentOmitted?: boolean;
}

export interface RunOptions {
  code: string;
  runtime?: RuntimeName;
  cwd?: string;
  timeoutMs?: number;
  maxMemoryMiB?: number;
  maxCpuCores?: number;
  /** Extra environment variables merged on top of the sandbox's clean base env. */
  env?: Record<string, string>;
  /** Mount host directories into the sandbox. */
  volumes?: Array<{ hostPath: string; sandboxPath: string; readOnly?: boolean }>;
  /** Secret names to inject from the daemon's secrets provider. */
  secrets?: string[];
  /** Allowed outbound network targets as host:port. Empty means deny all. */
  networkAllow?: string[];
}

export interface RunStreamOptions extends RunOptions {
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
}

export interface SandboxOptions {
  /** Host workspace directory. Read-only base; writes stay in the sandbox until commit(). */
  workspace: string;
  /** Runtime for runs unless overridden per run. Default: "node". */
  runtime?: RuntimeName;
  /** Relative working directory inside the workspace. Default: ".". */
  cwd?: string;
  /** Wall-clock timeout per run. Daemon default: 5000 ms. */
  timeoutMs?: number;
  /** RAM cap. Daemon default: 512 MiB. */
  maxMemoryMiB?: number;
  /** CPU cap, with burst allowance on cgroup v2. Daemon default: 1.0 core. */
  maxCpuCores?: number;
  /** Daemon endpoint: unix:///path or tcp://127.0.0.1:port. */
  endpoint?: string;
  /** Convenience alias for endpoint: "unix://" + socketPath. */
  socketPath?: string;
  /** Shared auth token for TCP endpoints. Default: SANDBOX_ENGINE_TOKEN. */
  token?: string;
  /** Socket timeout per request. Default: derived from the run timeout. */
  requestTimeoutMs?: number;
  /** How to interpret workspace on Windows. "auto" maps drive paths to /mnt/<drive> for WSL2. */
  pathStyle?: "auto" | "posix" | "windows";
  /** Default extra environment variables merged on top of the sandbox's clean base env. */
  env?: Record<string, string>;
}

export interface RunResult {
  sandboxId: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  warmHit: boolean;
  warnings: string[];
  fileDiffs: FileDiff[];
}

export interface DiffResult {
  sandboxId: string;
  files: FileDiff[];
}
