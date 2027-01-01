import { z } from "zod";

const volumeSchema = z
  .object({
    hostPath: z.string().min(1),
    sandboxPath: z.string().min(1),
    readOnly: z.boolean().optional(),
  })
  .strict();

export const runInputSchema = z
  .object({
    code: z.string().min(1).max(1048576).optional(),
    command: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(512)]).optional(),
    shell: z.boolean().optional(),
    runtime: z.string().min(1).max(64).optional(),
    workspace: z.string().min(1).optional(),
    sandboxId: z.string().min(1).optional(),
    cwd: z.string().max(1024).optional(),
    timeoutMs: z.number().int().min(10).max(120000).optional(),
    maxMemoryMiB: z.number().int().min(32).max(8192).optional(),
    maxCpuCores: z.number().min(0.1).max(8).optional(),
    env: z.record(z.string(), z.string()).optional(),
    volumes: z.array(volumeSchema).max(16).optional(),
    secrets: z.array(z.string().min(1)).max(32).optional(),
    networkAllow: z.array(z.string().min(1).max(255)).max(256).optional(),
    includeDiffContent: z.boolean().optional(),
  })
  .strict();

export const diffInputSchema = z
  .object({
    sandboxId: z.string().min(1),
    includeDiffContent: z.boolean().optional(),
  })
  .strict();

export const commitInputSchema = z.object({ sandboxId: z.string().min(1) }).strict();
export const killInputSchema = z.object({ sandboxId: z.string().min(1) }).strict();
export const listInputSchema = z.object({}).strict();
export const pingInputSchema = z.object({}).strict();

export const fileDiffSchema = z
  .object({
    path: z.string(),
    change: z.string(),
    kind: z.string().optional(),
    mode: z.string().optional(),
    size: z.number().optional(),
    target: z.string().optional(),
    content: z.string().optional(),
    contentBase64: z.string().optional(),
    contentOmitted: z.boolean().optional(),
  })
  .passthrough();

export const runOutputSchema = z
  .object({
    sandboxId: z.string(),
    stdout: z.string(),
    stderr: z.string(),
    exitCode: z.number(),
    durationMs: z.number(),
    timedOut: z.boolean(),
    truncated: z.boolean(),
    warmHit: z.boolean(),
    warnings: z.array(z.string()),
    fileDiffs: z.array(fileDiffSchema),
    resultTruncated: z.boolean().optional(),
  })
  .passthrough();

const filesOutputSchema = z
  .object({
    sandboxId: z.string(),
    files: z.array(fileDiffSchema),
    resultTruncated: z.boolean().optional(),
  })
  .passthrough();

export const diffOutputSchema = filesOutputSchema;
export const commitOutputSchema = filesOutputSchema;
export const killOutputSchema = z.object({ sandboxId: z.string(), killed: z.boolean() }).passthrough();
export const sessionSchema = z
  .object({
    sandboxId: z.string(),
    workspace: z.string(),
    runtime: z.string(),
    createdAt: z.string(),
    lastUsedAt: z.string(),
  })
  .passthrough();
export const listOutputSchema = z.object({ sessions: z.array(sessionSchema) }).passthrough();
const runtimeInfoSchema = z.object({ name: z.string(), available: z.boolean() }).passthrough();
export const pingOutputSchema = z
  .object({
    ok: z.boolean(),
    endpoint: z.string(),
    version: z.string().optional(),
    cliVersion: z.string().optional(),
    platform: z.string().optional(),
    protocol: z.string().optional(),
    capabilities: z.array(z.string()),
    runtimes: z.array(runtimeInfoSchema).nullable().optional(),
    daemonStartedByServer: z.boolean(),
    sandboxCount: z.number(),
  })
  .passthrough();

export const INSTRUCTIONS = `sandbox-engine MCP server: run code or commands in ephemeral copy-on-write sandboxes.

Workflow:
1. Call sandbox_run without sandboxId to create a sandbox from a workspace under the configured roots. It accepts either "code" (source for the runtime) or "command" (an argv array, or a string parsed like shell words; set shell:true to run it through /bin/sh inside the sandbox). Each new sandbox returns a sandboxId.
2. Call sandbox_run again with that sandboxId to continue in the same sandbox. Operations on one sandbox run in FIFO order.
3. Writes stay inside the sandbox until sandbox_commit applies them to the host workspace. sandbox_diff inspects changes first. sandbox_kill discards the sandbox. sandbox_list shows only sessions owned by this server process.
4. sandbox_ping reports daemon health, protocol version, and available runtimes (runtimes is null on older daemons; try a run to test).

Constraints:
- Workspace and volume host paths must resolve (after symlinks) to a directory under a configured --root. Dynamic client roots are not supported.
- networkAllow requires server flag --allow-network. volumes require --allow-volume (and writable volumes require the server not be in --read-only mode). --read-only blocks sandbox_commit.
- Cancelling an active sandbox_run kills that sandbox and discards its pending changes. Cancelling a queued call removes it from the queue without killing anything.
- Large results are bounded by --max-result-bytes and set resultTruncated:true; use includeDiffContent:false to omit file contents.
- Sessions are in memory only: a restarted MCP server does not know old sandboxIds (call sandbox_run without sandboxId to start a new one).`;

export const TOOL_DEFS = {
  sandbox_run: {
    title: "Run code or command in a sandbox",
    description:
      "Create or reuse a copy-on-write sandbox and run code or a command. Give exactly one of code or command. " +
      "Defaults: runtime node, cwd ., timeoutMs 5000 (10..120000), maxMemoryMiB 512 (32..8192), maxCpuCores 1 (0.1..8). " +
      "command may be an argv array or a string parsed with shell words; shell:true runs a command string with /bin/sh inside the sandbox. " +
      "includeDiffContent defaults to true; set false to omit file contents (contentOmitted:true). " +
      "First call without sandboxId creates a sandbox; later calls with sandboxId continue it. Cancelling an active run kills the sandbox and discards pending changes. " +
      "networkAllow needs --allow-network; volumes need --allow-volume; secrets are names only.",
  },
  sandbox_diff: {
    title: "Show pending sandbox changes",
    description:
      "Return changed files in an owned sandbox without modifying the host workspace. includeDiffContent defaults to true; set false to omit file contents (contentOmitted:true).",
  },
  sandbox_commit: {
    title: "Commit sandbox changes to host",
    description:
      "Apply all pending changes from an owned sandbox to the host workspace and remove the session. Blocked by --read-only. On CONFLICT the session is kept for inspection or kill.",
  },
  sandbox_kill: {
    title: "Discard a sandbox",
    description:
      "Destroy an owned sandbox and discard its pending changes. Missing daemon sessions are treated as already killed. Repeated kill returns SANDBOX_NOT_OWNED.",
  },
  sandbox_list: {
    title: "List owned sandboxes",
    description: "List active sandboxes owned by this server process with workspace, runtime, createdAt, and lastUsedAt.",
  },
  sandbox_ping: {
    title: "Ping daemon and list runtimes",
    description:
      "Check daemon reachability, protocol compatibility, and available runtimes. May auto-start a local daemon when --auto-start is set. runtimes is null when an older daemon omits PING.runtimes; in that case try a run.",
  },
} as const;
