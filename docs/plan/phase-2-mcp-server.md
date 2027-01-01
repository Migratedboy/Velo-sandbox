# Phase 2 — MCP server for coding agents

| Field | Value |
|---|---|
| Duration | 6–7 working days |
| Depends on | Phase 4 WP 4.1 CLI subcommand shell (for `sb mcp`); Phase 1 wrapper generator (`src/testing/wrappers.ts`) for `command` support; existing TypeScript SDK |
| Unlocks | Agent workflows; Phase 4 docs and CI MCP tests |
| Deliverable | Stdio MCP server with six tools: `sandbox_run`, `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, `sandbox_list`, `sandbox_ping` |

---

## 1. Goal

Give coding agents direct access to the sandbox engine through the Model Context Protocol (MCP) over stdio. The server is shipped in the npm package as `sandbox-mcp` and as `sb mcp`. It exposes exactly six tools, enforces workspace-root and feature policies, can auto-start a local daemon, and cleans up every sandbox on shutdown.

No breaking daemon protocol change is needed. Every tool maps to an existing SDK call. The one additive daemon change is an optional `runtimes` field in the `PING` response so agents can see which runtimes are available. The protocol string stays `sandbox-engine/1`; older daemons that omit `runtimes` are still supported with a fallback.

Out of scope for this phase:

- HTTP/SSE transport, OAuth, multi-user server, remote endpoints.
- Tools beyond the six listed above (no admin, secret-read, or raw host-shell tools). `sandbox_read_file`, `sandbox_write_file`, `sandbox_apply_patch`, and `sandbox_test` are post-v1 candidates (section 17).
- A separate `sandbox_cancel` tool. MCP request cancellation is handled through the protocol.
- Python MCP server. The Python SDK does not change.
- Dynamic workspace roots from MCP client `roots/list`. v1 uses `--root` flags only.
- Breaking daemon protocol changes.

---

## 2. Deliverables

- [ ] `sandbox-mcp` binary and `sb mcp` subcommand run an MCP stdio server.
- [ ] Six tools with fixed names and schemas:
  - `sandbox_run`
  - `sandbox_diff`
  - `sandbox_commit`
  - `sandbox_kill`
  - `sandbox_list`
  - `sandbox_ping`
- [ ] `sandbox_run` accepts either `code` or `command` (argv array or parsed string; optional `shell` flag). `command` uses the safe Phase 1 wrapper generator. No host shell.
- [ ] Workspace root policy (`--root`), read-only mode, network flag, volume flag, path and symlink checks, writable-volume warnings.
- [ ] Session ownership: the server tracks sandboxes it created and rejects unknown IDs. Stale/expired sessions are removed and reported clearly.
- [ ] Operation queue per sandbox: concurrent tool calls on the same `sandboxId` run one at a time; independent sandboxes run in parallel.
- [ ] MCP request cancellation (`notifications/cancelled`) stops queued calls and kills the active sandbox for a cancelled run; server stays alive.
- [ ] Progress notifications are throttled/coalesced; total result size is bounded; `includeDiffContent` can omit file bodies.
- [ ] Optional daemon auto-start with clean stop on exit, idle TTL, bind-race handling, and no token in argv or logs.
- [ ] Additive `PING.runtimes` field in the daemon and fallback in `sandbox_ping` for older daemons; protocol compatibility check.
- [ ] Server `initialize` instructions, tool descriptions that list defaults/limits, and output schemas / structured output with client compatibility fallback.
- [ ] Stdio integration tests with the official MCP client and a mock daemon; tests for cancellation, concurrency, stale sessions, auto-start race, progress throttling, and result bounds.
- [ ] Live test with the real daemon on Linux/WSL2 and Windows launcher.
- [ ] Cleanup on SIGINT, SIGTERM, stdin close, and uncaught errors.
- [ ] Client config examples for Claude Desktop, Cursor, and VS Code (Linux, macOS, Windows/WSL2).

---

## 3. Architecture

```text
MCP client (Claude Desktop / Cursor / VS Code)
        │ stdio JSON-RPC 2.0 (newline-delimited)
        ▼
sandbox-mcp / sb mcp
  main.ts       stdio transport + signal/EOF handling
  server.ts     MCP initialize, tools/list, tools/call, cancellation
  options.ts    flag parsing
  policy.ts     roots, flags, path/symlink checks
  sessions.ts   server-owned sandbox map + metadata + per-sandbox queue
  daemon.ts     ping, auto-start child daemon, bind-race handling, stop
  results.ts    result sizing, structured/text output, diff content filter
  progress.ts   progress notification throttle/coalescer
  tools/
    run.ts      sandbox_run
    diff.ts     sandbox_diff
    commit.ts   sandbox_commit
    kill.ts     sandbox_kill
    list.ts     sandbox_list
    ping.ts     sandbox_ping
        │ TypeScript SDK + Phase 1 wrapper generator
        ▼
sandboxd daemon (Unix socket or loopback TCP)
```

Key rule: **stdout is reserved for MCP protocol messages**. All logs, warnings, and debug output go to stderr. A single stray `console.log` breaks agents.

---

## 4. CLI and startup flags

```text
sandbox-mcp [options]
sb mcp [options]

Options:
  --root DIR                 Allowed workspace root; repeatable. Default: current directory.
  --read-only                Reject sandbox_commit and writable volume mounts.
  --allow-network            Allow networkAllow entries in sandbox_run. Default: deny.
  --allow-volume             Allow volumes in sandbox_run (host paths must stay under --root). Default: deny.
  --auto-start               Start a local sandboxd if a local endpoint is unreachable.
  --auto-start-idle-ttl SEC  Idle TTL for a self-started daemon. Default: 600.
  --daemon-bin PATH          Daemon binary for --auto-start (default: SANDBOX_ENGINE_DAEMON or "sandboxd" on PATH).
  --endpoint URL             unix:///path or tcp://127.0.0.1:port.
  --socket PATH              Shortcut for unix:// socket path.
  --token TOKEN              Auth token. Default: SANDBOX_ENGINE_TOKEN. Prefer the env var.
  --max-result-bytes N       Total serialized JSON result bound per tool call. Default: 1048576.
  --progress-interval-ms N   Minimum time between progress notifications. Default: 100.
  -h, --help                 Show help.
```

Rules:

- At least one root is always in effect. If `--root` is not given, use `process.cwd()`. Resolve every root with `realpath` at startup; reject a missing/non-directory root with exit code 2.
- Resolve relative `--root` paths against the startup working directory.
- Prefer `SANDBOX_ENGINE_TOKEN` over `--token`: command-line arguments can appear in process lists. If `--token` is used, never echo it back.
- `--auto-start` applies only to local endpoints: the platform default endpoint, an explicit `unix://` endpoint, or a loopback `tcp://127.0.0.1:<port>` / `tcp://[::1]:<port>` endpoint. Never auto-start for non-loopback hosts.
- `--max-result-bytes` must be at least 64 KiB and at most 16 MiB (the daemon frame limit).
- `--progress-interval-ms` must be 0–5000; 0 disables throttling (send every chunk) but still coalesces chunks in the same event-loop tick.
- `--root` should point to a narrow project directory. Document that a root such as `$HOME` lets sandboxed code touch any file under the home directory when volumes are enabled.
- Dynamic roots from MCP client `roots/list` are not supported in v1. Document that the server uses the startup roots only.

---

## 5. Tool catalog (complete for v1)

Exactly six tools. Every existing SDK/daemon operation is represented.

| # | Tool | Maps to | Read-only? | Destructive? |
|---|---|---|---|---|
| 1 | `sandbox_run` | `Sandbox.run` / `runStream` (daemon `RUN` / `RUN_STREAM`); `command` mode uses Phase 1 command wrapper | No (writes inside sandbox only) | No (host unchanged) |
| 2 | `sandbox_diff` | `Sandbox.diff` (daemon `GET_DIFF`) | Yes | No |
| 3 | `sandbox_commit` | `Sandbox.commit` (daemon `COMMIT`) | No | Yes (writes host workspace) |
| 4 | `sandbox_kill` | `Sandbox.kill` (daemon `KILL`) | No | Yes (discards sandbox writes) |
| 5 | `sandbox_list` | Server-side session map | Yes | No |
| 6 | `sandbox_ping` | Daemon `PING` + server state | Yes | No |

Tool annotations (MCP):

- `sandbox_run`: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`.
- `sandbox_diff`: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`.
- `sandbox_commit`: `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`.
- `sandbox_kill`: `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`.
- `sandbox_list`: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`.
- `sandbox_ping`: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`.

Tool descriptions must include: what the tool does, key defaults and limits (runtime default `node`, timeout default 5000 ms max 120000 ms, memory default 512 MiB, CPU default 1.0), and the basic workflow rule that first `sandbox_run` creates a sandbox and host files change only after `sandbox_commit`.

Error behavior:

- Tool execution errors return a normal MCP tool result with `isError: true` and a text content item containing JSON `{ "code": "...", "message": "...", "requestId"?: "..." }`. This lets agents read and recover from errors.
- Known codes: daemon/SDK codes (`INVALID_REQUEST`, `BAD_REQUEST`, `NOT_FOUND`, `UNSUPPORTED`, `SANDBOX_SETUP`, `UNAUTHORIZED`, `TIMEOUT`, `CONNECTION_ERROR`, `IO_ERROR`, `INTERNAL`, `CONFLICT`, `CANCELLED`), plus server policy codes `POLICY_DENIED`, `WORKSPACE_NOT_FOUND`, `SANDBOX_NOT_OWNED`, `DAEMON_UNAVAILABLE`, `DAEMON_INCOMPATIBLE`.
- Protocol errors (unknown tool, malformed JSON-RPC, invalid request structure) use standard JSON-RPC/MCP errors.
- Map `SANDBOX_SETUP` failures to actionable text (for example install the missing runtime, run `sb doctor`, check WSL2/daemon logs).
- Never include tokens, env values, or secret values in error messages or logs. Redact known token strings from daemon errors if present.

---

## 6. Tool schemas

### 6.1 `sandbox_run`

Runs code or a command in a sandbox. Creates a new sandbox when `sandboxId` is omitted; continues an existing server-owned sandbox when `sandboxId` is given.

Input schema:

| Field | Type | Required | Rules |
|---|---|---|---|
| `workspace` | string | No | Host workspace path. Default: first `--root`. Must resolve under a root. Rejected when `sandboxId` is set (a sandbox keeps its workspace). |
| `sandboxId` | string | No | Existing server-owned sandbox ID. |
| `code` | string | Conditional | Code to run directly in `runtime`. 1 byte to 1 MiB. Required unless `command` is set. |
| `command` | string \| string[] | Conditional | Command to run inside the sandbox. Array form is argv (no shell). String form is split with the shell-word parser. Required unless `code` is set. Exactly one of `code` and `command` is required. |
| `shell` | boolean | No | Default `false`. Only valid with `command`. When `true`, run the command string with `/bin/sh -c` inside the sandbox. If `command` is a string and `shell` is false, parse it into argv and run without a shell. Rejected when `code` is set. |
| `runtime` | string | No | Default `"node"`. Runtime name or alias accepted by daemon. For `command`, runtime picks the wrapper program used to spawn the command (for example `node`, `python`, `bash`, `ruby`, `php`, `go`, `rust`, `java`). |
| `cwd` | string | No | Default `"."`. Relative working directory inside workspace. |
| `timeoutMs` | integer | No | 10–120000. Default: daemon default (5000). |
| `maxMemoryMiB` | integer | No | 32–8192. Default: daemon default (512). |
| `maxCpuCores` | number | No | 0.1–8.0. Default: daemon default (1.0). |
| `env` | object<string,string> | No | Max 64 keys; valid POSIX names; value ≤ 32768 bytes. Reserved `SB_SHARD_*`/`SB_TEST_TARGETS` not needed here. |
| `volumes` | array of `{hostPath, sandboxPath, readOnly?}` | No | Only when `--allow-volume` is set. `hostPath` must resolve under a root. `sandboxPath` relative, no `..`. Writable mounts are rejected in read-only mode. |
| `secrets` | array<string> | No | Max 32 names; valid env names. Values never cross MCP; daemon injects and redacts. |
| `networkAllow` | array<string> | No | Only when `--allow-network` is set. Each entry `host`, `host:port`, `*.domain[:port]`, `*[:port]`, or `*:*` according to proxy rules. |
| `includeDiffContent` | boolean | No | Default `true`. When `false`, strip `content`/`contentBase64` from returned `fileDiffs` and mark each regular file `contentOmitted: true`. |

Behavior:

- New sandbox: create a `Sandbox` with the parsed workspace, runtime, cwd, limits, endpoint, token, and path style. Run through `runStream` internally. On success, record `{sandboxId, workspace (host-native absolute), runtime, createdAt, lastUsedAt}` in the session map.
- Existing sandbox: look up `sandboxId` in the session map. If absent, return `SANDBOX_NOT_OWNED` (do not probe the daemon with the ID). Run with per-run overrides (`runtime`, `cwd`, limits, env, volumes, secrets, networkAllow).
- If the run throws before creating a sandbox, do not add a map entry. If a new sandbox's first run fails after the daemon created a session, keep the ID only if the SDK reported one; attempt `kill` cleanup on failure.
- Stale sessions: if the daemon returns `NOT_FOUND` for a tracked `sandboxId` (idle reaper expired it, daemon restarted, or the sandbox was killed elsewhere), remove it from the session map and return an error with message "sandbox is no longer active; start a new sandbox". The same rule applies to `sandbox_diff`, `sandbox_commit`, and `sandbox_kill`.
- Command mode:
  - `command` array: argv directly. `command` string + `shell: false`: parse with the same shell-word parser used by the Action (quotes supported; no expansion/globs/pipes/redirects). `shell: true`: pass the string to `/bin/sh -c` inside the sandbox only.
  - Generate a wrapper program with the Phase 1 `buildCommandProgram(runtime, {argv, shell})` and send that as `code` to the daemon. The wrapper runs the child with inherited stdio and propagates its exit code (126/127 for permission/not-found, 128+signal when known).
  - Validate wrapper size against the 1 MiB code limit before sending. Never invoke a host shell and never concatenate arguments into code without escaping (the Phase 1 encoder handles this).
  - For `shell: true` with `command` array, reject (`INVALID_REQUEST`); shell mode needs a command string.
- Progress:
  - If the client sent `_meta.progressToken`, translate stdout/stderr chunks into `notifications/progress` messages on stdout. Increment progress per notification, prefix `stdout: ` or `stderr: `, and cap each message (for example 4 KiB, splitting long lines).
  - Throttle/coalesce notifications: buffer chunks and send at most one combined notification per `--progress-interval-ms` (default 100 ms), plus a final flush before the tool result. Always include the full output in the final result. Do not send notifications without a progress token.
- Cancellation:
  - Track each in-flight tool call by JSON-RPC request ID and progress token.
  - On MCP `notifications/cancelled` for a request: remove queued calls before they start; for an active `sandbox_run`, kill the sandbox (there is no daemon cancel op; cancellation discards sandbox changes), stop its progress notifications, and resolve the original request with a `CANCELLED` error result. The MCP server stays alive and continues serving other calls.
  - Document that cancelling a run kills its sandbox; the agent must create a new sandbox for later work.
- Concurrency:
  - All operations on one `sandboxId` are serialized through a per-sandbox FIFO queue (including diff/commit/kill). Calls on different sandboxes run in parallel.
  - Two first runs without `sandboxId` on the same workspace create separate sandboxes; do not deduplicate them.
  - A cancelled queued call is removed from the queue without affecting the active call. A cancelled active call follows the cancellation rule above.
- Result size:
  - Serialize the result JSON once. If the encoded result exceeds `--max-result-bytes`, first strip file diff content (mark `contentOmitted: true`), then truncate `stdout`/`stderr` from the end with a marker `...[truncated by sandbox-mcp]`, and set top-level `resultTruncated: true`. Never exceed the frame/transport bound silently.
  - Output strategy: when the client/protocol supports structured tool output (`structuredContent`) and supports `outputSchema`, return the structured object plus a short text summary in `content`; otherwise return the full JSON as a text content item. This avoids sending the same large JSON twice.
- Final result schema:

```json
{
  "sandboxId": "sb_...",
  "stdout": "...",
  "stderr": "...",
  "exitCode": 0,
  "durationMs": 42.5,
  "timedOut": false,
  "truncated": false,
  "resultTruncated": false,
  "warmHit": true,
  "warnings": [],
  "fileDiffs": [
    { "path": "tasks.json", "change": "added", "kind": "file", "size": 120, "content": "..." }
  ]
}
```

Output: JSON text content or `structuredContent` as described above. Keep the JSON text fallback for older clients.

- Validate all arguments before calling the SDK. SDK errors are caught and mapped to `isError: true` tool results. The MCP server stays alive after a tool error.

### 6.2 `sandbox_diff`

Input:

| Field | Type | Required | Rules |
|---|---|---|---|
| `sandboxId` | string | Yes | Must be owned by this server. |
| `includeDiffContent` | boolean | No | Default `true`. `false` returns file metadata only (`content`/`contentBase64` stripped, regular files marked `contentOmitted: true`). |

Behavior: call `Sandbox.diff()` for the tracked session (serialized through the per-sandbox queue). Return `{sandboxId, files}` with the same `FileDiff[]` shape as `sandbox_run`. Apply the same result size bound and truncation rules. No host writes. Stale session `NOT_FOUND` removes the map entry.

### 6.3 `sandbox_commit`

Input:

| Field | Type | Required | Rules |
|---|---|---|---|
| `sandboxId` | string | Yes | Must be owned by this server. Rejected when `--read-only` is set. |

Behavior:

- If `--read-only`: return `POLICY_DENIED`.
- Serialize with other operations on the same sandbox. Call `Sandbox.commit()` for the tracked session. On success, remove the ID from the session map and return `{sandboxId, files}`.
- On `CONFLICT` (host workspace changed during the sandbox): keep the sandbox ID in the map so the agent can inspect or kill it, return `isError: true` with code `CONFLICT`.
- On `NOT_FOUND` (daemon expired the sandbox or lost it): remove it from the map and return the error.
- On transport/timeout errors: keep the map entry (state may be uncertain) and return the error. A later `sandbox_diff` or `sandbox_kill` can resolve it.
- On cancellation while queued: remove from queue and return `CANCELLED`. On cancellation while the commit is in flight, let the in-flight daemon call finish or return uncertain-state error; do not kill the sandbox automatically because commit may have applied partially. Document this behavior.

### 6.4 `sandbox_kill`

Input:

| Field | Type | Required | Rules |
|---|---|---|---|
| `sandboxId` | string | Yes | Must be owned by this server. |

Behavior:

- If the ID is not in the map: return `SANDBOX_NOT_OWNED` (prevents touching another client's sandbox ID).
- Serialize with other operations on the same sandbox. Call `Sandbox.kill()` for the tracked session. Always remove the ID from the map, even if the daemon returns `NOT_FOUND` (treat missing daemon session as already killed). Return `{sandboxId, killed: true}`.
- Repeated kill of the same ID: second call returns a tool error `SANDBOX_NOT_OWNED` with message "sandbox is not active or not owned"; document.
- Cancellation queued kill: if a kill is queued behind a long run, cancellation of the kill request removes it from the queue without killing; the agent can call again.

### 6.5 `sandbox_list`

Input: none (empty object).

Output:

```json
{
  "sessions": [
    {
      "sandboxId": "sb_...",
      "workspace": "/abs/project",
      "runtime": "node",
      "createdAt": "2027-01-01T00:00:00.000Z",
      "lastUsedAt": "2027-01-01T00:00:05.000Z"
    }
  ]
}
```

Rules: only server-owned sessions; never call daemon internals; update `lastUsedAt` on successful `sandbox_run`, `sandbox_diff`, and failed `sandbox_commit` (CONFLICT). List is in-memory only: a restarted MCP server starts with an empty list even if daemon sessions still exist (section 7.3).

### 6.6 `sandbox_ping`

Input: none (empty object).

Output:

```json
{
  "ok": true,
  "endpoint": "unix:///tmp/sandbox-engine.sock",
  "version": "0.2.0",
  "platform": "linux",
  "protocol": "sandbox-engine/1",
  "capabilities": ["run", "diff", "commit", "kill", "volumes", "secrets", "network-allow", "streaming", "runtimes"],
  "runtimes": [
    { "name": "node", "available": true },
    { "name": "python", "available": true },
    { "name": "bash", "available": true },
    { "name": "ruby", "available": false }
  ],
  "daemonStartedByServer": false,
  "sandboxCount": 1
}
```

Behavior:

- Send `PING` via `callDaemon` with token and a short timeout (5 s).
- If unreachable and auto-start is allowed, try starting the daemon once, wait for PING, then return the result with `daemonStartedByServer: true`.
- Validate `protocol`: if present and not `sandbox-engine/1`, return `isError: true` with code `DAEMON_INCOMPATIBLE` and a message to update CLI/daemon. If `version` differs from the CLI version, log a warning to stderr and include both versions in the output; do not fail on version mismatch alone for MCP (Action requires exact match).
- `runtimes`: read from daemon `PING.runtimes` when present. If the daemon is older and omits the field, return `runtimes: null` and document the fallback in the tool description (agents can still attempt runs; errors tell them which runtime failed). The daemon change is additive: add `Runtimes []RuntimeInfo` to the `PING` payload, populated by resolving the built-in runtime list (`node`, `python`, `bash`, `ruby`, `php`, `go`, `rust`, `java`) with the existing runtime lookup. No engine behavior change.
- On unreachable: return `isError: true` with `DAEMON_UNAVAILABLE` and a message that tells the user how to start the daemon or enable `--auto-start`. Include a hint for Windows (`--daemon-bin` pointing to the WSL launcher).
- Never include the token.

---

## 7. Policy model

### 7.1 Path roots

Implement `src/mcp/policy.ts`:

```ts
export interface Policy {
  roots: string[];          // realpath, host-native absolute paths
  readOnly: boolean;
  allowNetwork: boolean;
  allowVolume: boolean;
  autoStart: boolean;
  autoStartIdleTTL: number; // seconds, default 600
  endpoint: string;
  token?: string;
  pathStyle?: "auto" | "posix" | "windows";
  maxResultBytes: number;
  progressIntervalMs: number;
}
```

Checks for a workspace path or volume host path:

1. Must be a non-empty string.
2. Resolve to an absolute host-native path (on Windows use drive/UNC path resolution; do not convert to a WSL path yet).
3. Resolve symlinks with `realpath` for existing paths. If missing → `WORKSPACE_NOT_FOUND` for workspace, `INVALID_REQUEST` for volume host path.
4. For workspaces and volumes, the path must be equal to or inside a root after realpath. Compare path segments with `path.relative(root, target)`: reject if it starts with `..` or is absolute.
5. Root itself is allowed as a workspace.
6. Only after policy checks, pass the host path to the SDK. The SDK applies Windows→WSL mapping (`D:\proj` → `/mnt/d/proj`, UNC → `/...`).
7. For `sandbox_run` with an existing `sandboxId`, passing a `workspace` value is rejected (`INVALID_REQUEST`) because the sandbox workspace is fixed at creation.

Root matching must use canonical case rules on Windows/macOS where filesystems may be case-insensitive; compare with `fs.realpath` and platform path rules. Add tests for `..`, prefix confusion (`/root/app` vs `/root/application`), symlink inside root pointing outside, nested symlinks, and Windows drive/UNC paths.

Residual risk: a local process could swap a symlink between the policy check and the daemon mount (time-of-check to time-of-use race). The policy check runs immediately before each SDK call and uses the resolved canonical path where possible. Document this local-process race as outside the v1 threat model; do not accept raw user-supplied relative paths after checking.

Dynamic roots from MCP client roots requests are not supported in v1. Agents must use paths under the startup `--root` flags.

### 7.2 Feature flags

- Network: `networkAllow` is rejected with `POLICY_DENIED` unless `--allow-network` is set. Even when allowed, the sandbox defaults to deny when the list is empty.
- Volumes: `volumes` is rejected with `POLICY_DENIED` unless `--allow-volume` is set. With the flag, every `hostPath` must pass the root check. Read-only volumes are allowed in `--read-only` mode; writable volumes are rejected in `--read-only` mode.
- Writable volumes can modify host files under an allowed root from sandboxed code. Document this clearly in `docs/mcp.md` and tool descriptions. Users should point `--root` at a narrow project directory. Consider a future `--allow-volume-write` split if users want read-only-by-default volumes.
- Read-only: `--read-only` rejects `sandbox_commit` and writable volumes. It does not block `sandbox_run` (writes inside the sandbox overlay are fine) or `sandbox_kill`.
- Secrets: allowed regardless of read-only; only names are accepted; daemon injects values and redacts them. Missing secret names are skipped by the daemon (existing behavior); document this.
- Env: capped by daemon rules; MCP validates basic types before calling SDK.
- Token: prefer `SANDBOX_ENGINE_TOKEN`; warn in docs that `--token` may be visible in process lists.

### 7.3 Session ownership and lifetime

- The server keeps a local handle map: daemon `sandboxId` → session metadata. All operations except `sandbox_run` without an ID require a handle in this map.
- `sandbox_run` with `sandboxId` not in the map → `SANDBOX_NOT_OWNED` (do not forward to daemon).
- Daemon `NOT_FOUND` during run/diff/commit/kill → remove the handle from the map and return a clear "session expired or inactive" error.
- `commit` removes the handle on success.
- The list is in memory only. If the MCP server restarts or crashes, it loses its handles. The daemon's idle reaper (default 1800 s; auto-started daemon uses `--auto-start-idle-ttl 600`) cleans up orphaned sessions. Tools on old IDs from the new server process return `SANDBOX_NOT_OWNED`. Document this limitation. Add an additive daemon `LIST_SESSIONS` op or a server state file only as a post-v1 change.
- Do not write daemon session state files in v1; they would add cross-process security and stale-state issues.

### 7.4 Operation queue and cancellation

- `SessionStore` owns a per-`sandboxId` promise chain (FIFO queue). Operations `run`, `diff`, `commit`, `kill` acquire the queue before calling the SDK.
- New sandbox creation reserves a temporary local key (or directly creates the sandbox) so two concurrent first runs on the same workspace each get their own sandbox.
- Cancellation registry: map JSON-RPC request ID → `{ state: "queued" | "active", abort: AbortController, sandboxId?, progressToken? }`.
- Queued cancel: remove from queue; return `CANCELLED` tool result; no daemon call.
- Active `sandbox_run` cancel: call `kill()` on its sandbox, stop progress, return `CANCELLED`; remove handle from map on successful kill. The daemon run is killed through the session kill (existing engine behavior stops workers). The SDK request may still resolve or error; ignore late result after cancellation marker.
- Active `sandbox_diff`/`sandbox_commit` cancel: do not kill automatically; wait for the in-flight call to settle (bounded) and return its result or a timeout/uncertain-state error; document. `sandbox_kill` cancel while active is a no-op (kill is already running) and the caller can call again.
- Concurrency tests needed: two runs same session (serialized order), run + diff, parallel sessions not blocked, cancel queued call, cancel active run kills only that session, server handles many simultaneous requests.

---

## 8. Daemon auto-start and lifecycle

Implement `src/mcp/daemon.ts`:

1. On first daemon-using tool call, check `PING` with a short timeout (for example 1.5 s).
2. If reachable: return status (and run the protocol compatibility check).
3. If unreachable and `policy.autoStart` is true and endpoint is local:
   - Find daemon binary: `--daemon-bin`, `SANDBOX_ENGINE_DAEMON`, then `sandboxd` on PATH; on Windows, `sandboxd.exe` or the WSL launcher binary. If not found: return `DAEMON_UNAVAILABLE` with install/start instructions, including `--daemon-bin` for the Windows launcher.
   - Build args: `serve --listen <endpoint> --idle-ttl <autoStartIdleTTL>` (default 600). Token is passed through the child process environment as `SANDBOX_ENGINE_TOKEN` only when policy has a token. Never put token on argv.
   - Spawn with stdout/stderr forwarded to parent stderr (or an inherited pipe forwarded to stderr) so daemon logs never hit MCP stdout. Set `windowsHide: true`.
   - Track `child` and `startedByServer = true`.
   - Wait for PING to succeed with retries (for example 40 × 250 ms = 10 s). Handle bind races: if the child exits before readiness and a PING now succeeds (another daemon won the socket/port), connect to that daemon, set `startedByServer = false`, and continue. If the child exits and PING still fails, return `DAEMON_UNAVAILABLE` with the log tail. If the child stays alive but PING times out, kill the child and return the error.
   - If two MCP servers race to start a daemon, only one child binds; the other detects the successful PING and does not own or stop the daemon.
4. If the daemon exits unexpectedly while running, report `DAEMON_UNAVAILABLE` on the next tool call; do not crash the server process.
5. On server shutdown: kill all owned sandboxes (best effort, bounded 3 s total), then stop the daemon only if `startedByServer` (SIGTERM, wait up to 3 s, then SIGKILL). Never stop a daemon the server did not start.
6. Protocol check: after any successful PING, if `protocol` is present and not `sandbox-engine/1`, return `DAEMON_INCOMPATIBLE`; if `version` differs from CLI version, log stderr warning and include versions in `sandbox_ping`.

Shutdown triggers:

- `SIGINT`, `SIGTERM`
- stdin `end`/`close` (client closed the pipe)
- uncaught exception/unhandled rejection: log to stderr, run cleanup, exit 1
- normal EOF exit code 0

Guard cleanup with a once-flag so signals and EOF do not double-run. The MCP server must not exit before pending tool calls are settled or cancelled. Bound cleanup time and force exit on a second signal or after a hard deadline (for example 10 s).

---

## 9. MCP protocol implementation

- Use the official `@modelcontextprotocol/sdk` TypeScript package, pinned to an exact version in `package.json` dependencies (and lockfile). If the SDK adds a large dependency tree, verify install size and document the decision; do not hand-roll unless the SDK fails Node 20 or Windows tests.
- Protocol behavior:
  - `initialize`: return server name `sandbox-engine`, version from package, `instructions` describing the workflow (first `sandbox_run` creates a sandbox; changes are pending until `sandbox_commit`; paths must stay under configured roots; `sandbox_run` accepts code or command), and capabilities `{ tools: {} }` (tools only; no resources/prompts in v1). Echo supported protocol version through the SDK.
  - `tools/list`: return the six tools with JSON Schema input schemas generated from shared validators (for example zod definitions in `schemas.ts`), annotations, descriptions with defaults/limits, and output schemas where supported.
  - `tools/call`: validate name and arguments strictly. Unknown arguments are rejected. Respect progress tokens and cancellation notifications. Handle concurrent calls (section 7.4).
  - `ping` (MCP-level ping) handled by transport/SDK.
- Structured output compatibility:
  - Detect whether the negotiated MCP protocol version and client support `structuredContent`/`outputSchema`. When supported, return `structuredContent` plus a short text content summary; otherwise return the full JSON text content. Never send both full copies.
  - Keep output schemas stable and additive; bump tool schema docs on breaking changes.
- Progress notifications:
  - Use `src/mcp/progress.ts` to buffer stdout/stderr chunks per request and emit combined `notifications/progress` at most once per `--progress-interval-ms`, with a final flush before the result. Stop emitting after cancellation.
- Stdio:
  - Logging helper writes to `process.stderr` with a `sandbox-mcp:` prefix and optional debug level (`SANDBOX_MCP_DEBUG=1`).
  - Override any library logger that writes to stdout (configure MCP SDK logger to stderr).
  - Handle EPIPE on stdout when the client disconnects.
  - Never call `process.exit()` inside tool handlers; let cleanup finish.
- Entry points:
  - `sdk/typescript/src/mcp/main.ts` exports `main()`.
  - `sdk/typescript/src/cli/mcp.ts` calls the same `main()` with the remaining args.
  - `package.json` `bin`: `{ "sb": "./dist/cli.js", "sandbox-mcp": "./dist/mcp/main.js" }`.
  - Both files start with `#!/usr/bin/env node` and build with executable bit preserved by npm.
- `--help` works for both `sandbox-mcp --help` and `sb mcp --help` without starting the server.

---

## 10. Client configuration examples

These examples go into `docs/mcp.md` and the README. Use a pinned version placeholder `<version>` for docs; tests validate the JSON shape.

### Claude Desktop (macOS/Linux)

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@<version>", "mcp", "--root", "/home/me/projects"],
      "env": {
        "SANDBOX_ENGINE_ENDPOINT": "unix:///tmp/sandbox-engine.sock"
      }
    }
  }
}
```

### Cursor

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@<version>", "mcp", "--root", "/home/me/projects", "--auto-start"]
    }
  }
}
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "sandbox": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "sandbox-engine@<version>", "mcp", "--root", "${workspaceFolder}"],
      "env": {
        "SANDBOX_ENGINE_ENDPOINT": "unix:///tmp/sandbox-engine.sock"
      }
    }
  }
}
```

### Windows with WSL2 daemon

Start the Windows launcher first (token in WSLENV), then configure:

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "sandbox-engine@<version>", "mcp", "--root", "D:\\projects"],
      "env": {
        "SANDBOX_ENGINE_ENDPOINT": "tcp://127.0.0.1:7522",
        "SANDBOX_ENGINE_TOKEN": "<token>"
      }
    }
  }
}
```

Windows with auto-start:

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "cmd",
      "args": [
        "/c", "npx", "-y", "sandbox-engine@<version>", "mcp",
        "--root", "D:\\projects", "--auto-start",
        "--daemon-bin", "D:\\tools\\sandboxd-windows-amd64.exe"
      ]
    }
  }
}
```

Notes for docs:

- Do not put real tokens in example files committed to repos. Prefer `SANDBOX_ENGINE_TOKEN` in env over `--token` because argv can appear in process lists.
- On Windows, `npx` through `cmd /c` avoids `.cmd` shim issues in clients that spawn processes without a shell.
- With `--auto-start` on Windows, `--daemon-bin` must point at the Windows WSL launcher (`sandboxd-windows-amd64.exe`) with the Linux sibling binary next to it; auto-start cannot directly spawn a Linux ELF inside WSL.
- Tools are limited to the six names in this plan; document their policy flags and defaults.

---

## 11. Code layout

```text
sdk/typescript/src/
  mcp/
    main.ts          # entry, stdio transport, signal/EOF handling
    server.ts        # createServer(policy): MCP server with six tools, instructions
    options.ts       # flag parsing for sandbox-mcp / sb mcp
    policy.ts        # roots, path checks, feature flags
    sessions.ts      # session map, ownership, per-sandbox FIFO queues
    cancellation.ts  # request registry, cancelled notification handling
    results.ts       # result size bound, diff content filter, structured/text output
    progress.ts      # progress notification throttle/coalescer
    daemon.ts        # ping, protocol check, auto-start, bind-race handling, stop
    schemas.ts       # zod input schemas + tool metadata + output schemas
    redact.ts        # token/path-safe error formatting
    tools/
      run.ts
      diff.ts
      commit.ts
      kill.ts
      list.ts
      ping.ts
  cli/
    mcp.ts           # sb mcp adapter
sdk/typescript/test/
  mcp-options.test.ts
  mcp-policy.test.ts
  mcp-command.test.ts       # command wrapper integration with Phase 1 wrappers
  mcp-tools.test.ts         # tool handlers with fake SessionManager/SDK
  mcp-cancel.test.ts        # queued and active cancellation
  mcp-concurrency.test.ts   # per-sandbox serialization, parallel sandboxes
  mcp-results.test.ts       # result bound, includeDiffContent, progress throttling
  mcp-stdio.test.ts         # real MCP client over stdio + mock daemon
  mcp-live.test.ts          # optional live daemon test (env-gated)
  helpers/
    fake-daemon.ts
```

Also update Go daemon (additive PING field):

```text
internal/engine/runtime.go        # helper to list built-in runtimes + availability
internal/engine/engine_linux.go   # expose runtime list via engine or server helper (small adapter)
internal/daemon/server.go         # PING payload includes runtimes when available
internal/protocol/protocol.go     # RuntimeInfo type + PingResult.Runtimes (omitempty)
```

Design for testability:

- `SessionStore` interface: `create`, `get`, `set`, `delete`, `list`, `enqueue(sandboxId, task)`.
- `SandboxFactory` interface: create a `Sandbox` for a workspace; default uses the SDK; tests inject a fake.
- `DaemonController` interface: `ping`, `start`, `stop`, `status`; tests inject a fake and a real child process for auto-start tests.
- `CommandProgramBuilder` injected/imported from `../testing/wrappers.js`.

---

## 12. Work breakdown and schedule

| Day | Tasks | Output |
|---|---|---|
| 1 | Options parser, policy/root canonicalization, path checks, session store with queues, cancellation registry, result/progress helpers; unit tests. | Policy/queue/result unit tests pass. |
| 2 | MCP server skeleton with official SDK: initialize with instructions, tools/list with schemas/annotations/descriptions, tools/call dispatch, structured/text output helper, stdout hygiene, `--help` for `sandbox-mcp` and `sb mcp`. | Stdio handshake test passes. |
| 3 | Tools: ping, list, run (code and command modes, progress notifications, new/continue session). | Mock-daemon stdio tests for ping/list/run pass. |
| 4 | Tools: diff, commit, kill; error mapping; session ownership; policy paths; stale session cleanup. | All six tool tests pass. |
| 5 | Cancellation (queued + active), per-sandbox concurrency, progress throttling, result size truncation/bounds, auto-start with bind-race handling + idle TTL + protocol check, shutdown cleanup, Windows/UNC path tests. | Cancellation/concurrency/auto-start tests pass. |
| 6 | Additive daemon `PING.runtimes` change + Go tests; live stdio test with real daemon on Linux/WSL2; Windows launcher live MCP test. | Live tests pass; `PING.runtimes` works with fallback. |
| 7 | Docs (`docs/mcp.md`, configs, troubleshooting, warnings), README updates; real client/inspector check; fix findings. | Acceptance checklist green. |

---

## 13. Test plan

### 13.1 Unit tests

Policy:

- Root matching: inside, root itself, sibling prefix (`/root/app` vs `/root/application`), `..` escape, absolute volume path, relative workspace.
- Symlink escape: symlink inside root pointing outside → rejected; symlink workspace inside root → accepted using realpath.
- Windows path rules: drive paths, UNC paths, case-insensitive roots, mapped WSL paths accepted only after root check (run on Windows and with platform-injected path helpers for CI on Linux).
- Read-only: commit rejected; writable volume rejected; read-only volume allowed; network rejected unless flag; volume rejected unless flag.
- Reserved/unknown arguments and wrong types produce `INVALID_REQUEST`.

Command mode:

- `code` and `command` both set → rejected; neither set → rejected; `shell` with `code` → rejected; `shell: true` with argv array → rejected.
- `command` string parsed with shell-word rules (quotes, escapes, unterminated quote error, pipes/redirects treated as literal args).
- Wrapper generation uses Phase 1 `buildCommandProgram`; hostile argv (`'`, `"`, `$()`, backticks, newlines, unicode) stays inside child argv in code mode; `shell: true` documents intentional shell semantics inside sandbox.
- `command` wrapper size checked against 1 MiB limit.
- Runtime default and aliases accepted; invalid runtime returns daemon/SDK error cleanly.

Tool handlers (fake SDK/daemon):

- `sandbox_run` creates a sandbox on first call, reuses on second with `sandboxId`, rejects foreign ID, forwards all limits/env/volumes/secrets/networkAllow, returns file diffs and warnings.
- `sandbox_diff` returns files; `includeDiffContent: false` strips content fields and marks `contentOmitted`; `sandbox_commit` removes session on success, keeps session on CONFLICT and returns the error; read-only rejects; `sandbox_kill` removes session and rejects unknown IDs; repeated kill rejection.
- `sandbox_list` returns only owned sessions with metadata and updated `lastUsedAt`.
- `sandbox_ping`: daemon fields + `runtimes`; older daemon without `runtimes` → `runtimes: null`; protocol mismatch → `DAEMON_INCOMPATIBLE`; version mismatch → stderr warning; unreachable without auto-start gives `DAEMON_UNAVAILABLE`; token never appears in output or errors.
- Stale session: daemon `NOT_FOUND` on run/diff/commit removes map entry with clear error; kill on stale removes and returns success.
- Daemon errors map to `isError: true` tool results with stable codes; server continues to serve later calls.

Results/progress/concurrency/cancellation (injected fakes):

- Result size bound: large stdout/stderr/fileDiffs trimmed in the documented order; `resultTruncated` set; no result exceeds `--max-result-bytes`; includeDiffContent applied before truncation.
- Progress: chunks coalesced within interval; final flush before result; no notification when no token; max message size cap; cancellation stops notifications.
- Queue: two calls on same session execute FIFO; diff waits for run; two different sandboxes run concurrently; cancelled queued call never starts; cancelled active run kills its sandbox and others continue.
- Cancellation registry cleanup on completion; unknown cancellation notification ignored safely.
- Auto-start: bind race where child exits but existing daemon answers PING → server connects and does not own daemon; bind failure with no daemon gives clear error + log tail; idle TTL argument passed; fake daemon stub verifies stop behavior.

### 13.2 Stdio integration tests (mock daemon)

- Start the real MCP server process via `sb mcp --root <tmp>` and connect with the official MCP client over stdio.
- Verify initialize returns `instructions`; tools/list returns exactly six tools with expected names, schemas, annotations, descriptions containing defaults; output schema shape.
- Verify `sandbox_run` works with `code` and with `command` (argv array and string); verify `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, `sandbox_list`, `sandbox_ping`.
- Capture server stdout separately from MCP frames: every line must be a valid JSON-RPC message (no logs, no npm banners).
- Send `notifications/cancelled` mid-run with a mock daemon that delays; verify the original call returns `CANCELLED`, a KILL was sent, and a following call still works.
- Two concurrent `sandbox_run` calls on same `sandboxId`: mock daemon records start/end order and verifies no overlap; different sandbox IDs overlap.
- Progress notifications: burst chunks produce at most expected timed batches plus final flush; no message exceeds cap.
- Client disconnect (close stdin) makes the server exit 0 after killing tracked sandboxes (mock daemon records KILL calls).
- SIGTERM and SIGINT trigger cleanup and exit within bounded time (for example 5 s); second signal forces exit.
- Auto-start tests with fake daemon binary: starts, waits for ping, serves tool, stops on exit; does not stop external daemon; bind race with already-running daemon simulated.
- Malformed JSON-RPC input and unknown arguments produce clean protocol/tool errors without crashing or writing stray stdout.
- `--root` invalid → exit 2 with stderr message; daemon missing with auto-start off → server starts and tool returns `DAEMON_UNAVAILABLE`.

### 13.3 Live tests (real daemon)

Linux/WSL2:

1. Start `sandboxd serve` on a temp socket with a token.
2. Launch `sandbox-mcp --root <tmp> --endpoint <sock> --token <token>` via stdio.
3. Through MCP: `sandbox_ping` (verify `runtimes`), `sandbox_run` code mode writing `out.txt` (verify stdout, fileDiffs), `sandbox_run` command mode (`command: ["node", "--test"]` in `examples/task-cli` or a small test workspace), `sandbox_list` shows sessions, `sandbox_diff` shows file and omits content with `includeDiffContent: false`, `sandbox_commit` writes host file and clears list, new `sandbox_run` + `sandbox_kill` leaves host unchanged.
4. Policy live checks: `networkAllow` denied without flag and allowed with `--allow-network`; volume denied without flag and allowed with `--allow-volume`; commit rejected with `--read-only`; foreign `sandboxId` rejected; symlink escape rejected.
5. Cancellation live: start a sleeping run, send cancellation, verify `CANCELLED`, sandbox killed, host unchanged, another call works.
6. Stale session live: expire/kill sandbox via daemon or restart daemon, then run/diff on old ID → clear expired error and map cleared.
7. Auto-start live: run with `--auto-start` and no daemon, execute run, confirm daemon started and stopped on exit; test two servers starting simultaneously.
8. Verify no leftover child processes or sandbox sessions after server exit.

Windows launcher:

- Start the Windows launcher with a token and temp secrets file; run MCP server from Windows Node with `--root <Windows temp dir>`; verify `sandbox_run` code + command, Windows path mapping, volume mapping, `sandbox_ping` endpoint, commit writes the Windows host file. If using auto-start, pass `--daemon-bin` to the Windows launcher binary and verify.

### 13.4 Client compatibility checks

- Use at least one real MCP client or the MCP Inspector against the built package before closing the phase. Check initialize instructions, six tools visible, run/diff/commit/kill flow, and progress display. Record the client name/version and tested flow in phase notes.
- Validate config JSON snippets in docs with a test script.

---

## 14. Acceptance criteria

- [ ] `sb mcp` and `sandbox-mcp` both start a stdio MCP server; stdout contains only protocol frames.
- [ ] `initialize` returns clear instructions; `tools/list` returns exactly six tools with correct names, schemas, annotations, defaults in descriptions, and output schemas.
- [ ] `sandbox_run` works with `code` and `command` (argv, string parse, `shell: true` inside sandbox); no host shell is ever invoked; hostile argument tests pass.
- [ ] Each tool works end-to-end against the real daemon on Linux/WSL2 and the Windows launcher.
- [ ] Workspace root policy rejects outside paths, `..`, and symlink escapes for workspace and volumes; `--read-only`, `--allow-network`, and `--allow-volume` behave as specified and are tested; writable-volume and token-env warnings documented.
- [ ] Concurrent calls on one sandbox serialize; different sandboxes run in parallel; cancellation of queued and active calls works and leaves the server healthy.
- [ ] Progress notifications are throttled; result size bound and `includeDiffContent` work; no oversized or duplicate full payload.
- [ ] Stale/expired sessions are removed with clear errors; server restart limitation documented; auto-started daemon uses bounded idle TTL.
- [ ] Auto-start starts a local daemon only when allowed, handles bind races, never leaks token in argv/logs, stops only the daemon it started.
- [ ] Additive `PING.runtimes` works with new daemon and falls back cleanly on older daemon; protocol mismatch returns `DAEMON_INCOMPATIBLE`.
- [ ] Shutdown on stdin EOF, SIGINT, SIGTERM, cancellation, and uncaught errors kills all owned sandboxes and exits cleanly.
- [ ] Unknown/foreign `sandboxId` values cannot touch sessions owned by other clients.
- [ ] Unit, stdio integration, live daemon, Windows launcher, and real client checks pass; `npm test` and `npm run build` pass; Go tests pass for the additive PING change.
- [ ] `docs/mcp.md` has copy-paste configs for Claude Desktop, Cursor, VS Code, and Windows/WSL2; examples use placeholders, not real tokens.

---

## 15. Risks and mitigations

| Risk | Mitigation |
|---|---|
| stdout noise breaks MCP clients | Route all logging to stderr, configure SDK logger, add stdio test that parses every output line as JSON-RPC. |
| Command mode expands attack surface | Reuse tested Phase 1 wrapper generator; no host shell; `shell: true` only inside sandbox; hostile argv tests for every runtime; validate code size. |
| Cancelling a run kills the sandbox and discards changes | Document clearly in tool description and error message; queued calls cancel without effect; tests check cleanup. |
| Per-sandbox queue deadlock or starvation | FIFO promise chain with error-safe release (`finally`); timeouts bounded by run/SDK timeouts; cancelled queued entries removed; concurrency tests. |
| Path policy bypass through symlinks, `..`, or Windows drive case tricks | Canonicalize with realpath and platform path rules; test symlink/nested/prefix cases; reject before SDK call; document local TOCTOU residual risk. |
| Agent commits unexpected files or hits host outside root | Commit only for owned sandbox IDs, workspace fixed at creation, roots enforced, read-only flag, destructive annotation; writable volume warning and narrow-root guidance. |
| Foreign sandbox ID allows cross-client access | Session ownership map; reject unknown IDs before contacting daemon; expired IDs cleared on NOT_FOUND. |
| Token leaks through process list, errors, or logs | Prefer env token; never pass auto-start token on argv; never log; redact in error messages; tests assert absence. |
| Auto-start race with another MCP server or existing daemon | Re-ping if child exits; adopt reachable daemon without ownership; stop only owned child; tests simulate race. |
| Progress flooding or huge results crash clients | Throttle notifications with final flush; bound message size and total result; strip diff content first; optional `includeDiffContent: false`; tests assert bounds. |
| Old daemon lacks `PING.runtimes` | Optional field; `sandbox_ping` returns `runtimes: null` fallback; no protocol string change. |
| Server restart loses session map; orphan sessions until idle reaper | Document; auto-start idle TTL default 600 s; future daemon `LIST_SESSIONS` op; shutdown cleanup best effort. |
| Large tool results exceed client limits | Daemon limits + MCP result bound + diff content filter; structured/text strategy avoids duplicate full payload. |
| Official MCP SDK changes or dependency weight | Pin exact version; wrap protocol adapter; test with inspector and real client; verify Node 20 support. |
| Secret values in env output or errors | Server only forwards names; daemon redacts values; error redaction helper; tests assert no secret value appears in tool output or logs. |
| Shutdown hangs on pending calls | Track in-flight calls; cancellation kills active runs; bounded cleanup; force exit on second signal or deadline. |
| Dynamic roots not supported confuses client users | Clear `instructions` and docs: use `--root`; error message for outside paths names the allowed roots. |

---

## 16. Documentation deliverables

- `docs/mcp.md`: overview, installation, all six tools with schemas and defaults, policy flags, command vs code mode, cancellation behavior, auto-start, troubleshooting, client configs (including Windows auto-start), writable-volume and token-env warnings, server restart limitation.
- `sdk/typescript/README.md`: bin list (`sb`, `sandbox-mcp`), `sb mcp`, short example.
- Root `README.md`: MCP section in features and quick start; link `docs/mcp.md`.
- Help output for `sandbox-mcp --help` and `sb mcp --help`.

---

## 17. Post-v1 tool candidates (not part of this phase)

| Candidate | Why not v1 | Notes |
|---|---|---|
| `sandbox_read_file` / `sandbox_list_files` | Agents can run file reads through `sandbox_run` or use host file tools; needs new daemon read op for safety and efficiency. | Add after deciding protocol + path policy. |
| `sandbox_write_file` / `sandbox_apply_patch` | `sandbox_run` code/command can write files; another write path adds policy surface. | Useful for agents without host file tools; design with path policy tests. |
| `sandbox_test` | Agents can run tests through `sandbox_run` command mode; `sb test` remains available for CI. | Wraps Phase 1 runner; returns JSON test report; optional later. |
| `sandbox_cancel` | Standard MCP cancellation covers this. | No extra tool; if clients lack cancellation, revisit. |
| Daemon `LIST_SESSIONS` / `CANCEL` ops | Requires daemon protocol additions; v1 uses ownership map + kill. | Additive ops if cross-process reattach or graceful cancel is requested. |

---

## 18. Handoff to later phases

- Phase 4 docs final pass and CI job running MCP stdio tests (`sb mcp` mock-daemon tests, cancellation/concurrency tests, and live daemon test).
- Phase 5 security review uses the policy and command tests in section 13.1 and adds Windows/UNC, hostile-input, and cancellation stress cases.
- Future tools require a new plan and must use the same root policy, session ownership, result bounds, and cancellation rules. No hidden tool may bypass policy or ownership.
