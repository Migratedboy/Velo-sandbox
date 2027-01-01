# MCP server (`sandbox-mcp` / `sb mcp`)

`sandbox-engine` ships a stdio Model Context Protocol (MCP) server. It exposes six tools that let an AI agent run code or commands in copy-on-write sandboxes, inspect changes, commit them, and clean up.

For client-specific setup (Claude Desktop, Cursor, VS Code, Windsurf, Continue, Cline, Zed, Goose, JetBrains, and more), see [mcp-clients.md](mcp-clients.md).

The server talks only to the local `sandboxd` daemon. It has no HTTP transport, no OAuth, and no resources or prompts in v1.

## Requirements

- Node.js 20 or newer.
- `sandboxd` reachable, or `--auto-start` with a local `sandboxd` binary.
- A workspace directory under a `--root` flag. The default root is the current directory.

## Quick start

```bash
# Run the dedicated bin
sandbox-mcp --root /home/me/projects

# Or use the sb adapter (same server, same options)
sb mcp --root /home/me/projects

# Read-only, with auto-start of a local daemon that stops when the server exits
sb mcp --root /home/me/projects --read-only --auto-start
```

`--help` works for both entry points and does not start the server:

```bash
sandbox-mcp --help
sb mcp --help
```

All MCP output on stdout is JSON-RPC protocol traffic. Logs go to stderr with a `sandbox-mcp:` prefix.

## Tools

### `sandbox_run`

Create a sandbox, or continue an existing one with `sandboxId`. Give **exactly one** of `code` or `command`.

| Field | Type | Default | Rules |
|---|---|---|---|
| `code` | string | – | Source for the selected runtime (1 byte to 1 MiB). |
| `command` | string or string[] | – | Argv array, or a string split like shell words. |
| `shell` | boolean | `false` | Only with `command`. Requires `command` to be a string; runs it with `/bin/sh -c` **inside** the sandbox. |
| `runtime` | string | `node` | `node`, `python`, `bash`, `ruby`, `php`, `go`, `rust`, `java`, or aliases. Defaults to the session runtime for an existing sandbox. |
| `workspace` | string | first root | Host directory under a root. Rejected when `sandboxId` is set. |
| `sandboxId` | string | – | Continue an owned sandbox. Foreign IDs return `SANDBOX_NOT_OWNED`. |
| `cwd` | string | `.` | Relative working directory inside the workspace. |
| `timeoutMs` | integer | daemon `5000` | `10..120000`. |
| `maxMemoryMiB` | integer | daemon `512` | `32..8192`. |
| `maxCpuCores` | number | daemon `1` | `0.1..8`. |
| `env` | record | – | Up to 64 variables, POSIX names, values up to 32768 bytes. |
| `volumes` | array | – | Requires `--allow-volume`; at most 16. Each `hostPath` must be under a root. |
| `secrets` | string[] | – | Secret names only; up to 32. Missing names are skipped by the daemon. |
| `networkAllow` | string[] | – | Requires `--allow-network`; up to 256 `host:port` entries. Empty means deny all. |
| `includeDiffContent` | boolean | `true` | Set `false` to omit file contents (`contentOmitted: true`). |

Each first run returns a new `sandboxId`. Later `sandbox_run` calls with that ID run in the same sandbox. Operations on one sandbox are serialized in FIFO order; different sandboxes run in parallel.

Large results are bounded by `--max-result-bytes` (default 1048576, minimum 65536). Truncation order: strip file contents, trim `stdout`/`stderr`, then drop trailing warnings/diff entries. Truncated results set `resultTruncated: true`.

### `sandbox_diff`

Input: `{ "sandboxId": string, "includeDiffContent"?: boolean }`. Default `includeDiffContent` is `true`. Returns `{ sandboxId, files, resultTruncated? }` without touching the host.

### `sandbox_commit`

Input: `{ "sandboxId": string }`. Applies pending changes to the host workspace and removes the session. Returns `{ sandboxId, files }`.

- `--read-only` rejects this tool with `POLICY_DENIED`.
- On `CONFLICT` the session stays in `sandbox_list` so you can inspect or kill it.
- On `NOT_FOUND` the session is removed.
- On a transport/timeout error the session stays because state may be uncertain.

### `sandbox_kill`

Input: `{ "sandboxId": string }`. Destroys an owned sandbox and discards its changes. Returns `{ sandboxId, killed: true }`. A daemon `NOT_FOUND` is treated as already killed. A repeated kill returns `SANDBOX_NOT_OWNED`.

### `sandbox_list`

Input: `{}`. Returns `{ "sessions": [{ sandboxId, workspace, runtime, createdAt, lastUsedAt }] }` for sandboxes owned by this server process.

### `sandbox_ping`

Input: `{}`. Returns daemon version, platform, protocol, capabilities, runtimes, endpoint, `daemonStartedByServer`, and `sandboxCount`. The token is never included.

- `runtimes` is the daemon's `PING.runtimes` list (`{ name, available }`). Older daemons that omit it return `runtimes: null`; try a run to check a runtime.
- A protocol other than `sandbox-engine/1` returns `DAEMON_INCOMPATIBLE`.
- A version mismatch logs a stderr warning and includes both versions; it does not fail the tool.
- An unreachable daemon returns `DAEMON_UNAVAILABLE` with start hints, unless `--auto-start` starts a local daemon.

## Code mode vs command mode

- **Code mode** sends `code` to the runtime as stdin (for example `console.log('hi')` for Node). No host shell is involved.
- **Command mode** wraps argv in a small program generated for the selected runtime (`node`, `python`, `bash`, `ruby`, `php`, `go`, `rust`, `java`) and sends that program as code. The wrapper spawns the command with inherited stdio and propagates its exit code, using no host shell. Generated wrappers have a 1 MiB code limit.
- A string `command` is parsed as whitespace-separated words with single quotes, double quotes, and backslash escapes. Pipes, redirects, globs, variable expansion, and `;` are **not** interpreted; they become literal arguments.
- `shell: true` with a string `command` intentionally runs `/bin/sh -c <command>` **inside** the sandbox. Host shells are never used.
- Command arguments are passed as child argv; hostile values such as quotes, `$()`, backticks, newlines, and glob characters stay inside that argv. Code mode has the same property.

## Policy flags

| Flag | Effect |
|---|---|
| `--root DIR` | Allowed workspace and volume root. Repeatable. Defaults to the current directory. Roots are resolved with realpath. |
| `--read-only` | Blocks `sandbox_commit` and writable volume mounts. `sandbox_run` (writes in the overlay) and `sandbox_kill` still work. |
| `--allow-network` | Allows `networkAllow` entries in `sandbox_run`. Without it, `networkAllow` returns `POLICY_DENIED`. |
| `--allow-volume` | Allows `volumes` in `sandbox_run`. Without it, `volumes` returns `POLICY_DENIED`. |
| `--auto-start` | Starts a local `sandboxd` when the endpoint is unreachable. Never used for non-local endpoints. |
| `--auto-start-idle-ttl SEC` | Idle TTL for the self-started daemon. Default `600`. |
| `--daemon-bin PATH` | Daemon binary for auto-start. Default `SANDBOX_ENGINE_DAEMON`, then `sandboxd` (`sandboxd.exe` on Windows). |
| `--endpoint URL` | `unix:///path` or `tcp://127.0.0.1:port`. |
| `--socket PATH` | Shortcut for `unix://PATH`. |
| `--token TOKEN` | Auth token. Default `SANDBOX_ENGINE_TOKEN`; prefer the environment variable. |
| `--max-result-bytes N` | Per-call JSON result bound. Default `1048576`, range `65536..16777216`. |
| `--progress-interval-ms N` | Minimum interval between progress notifications. Default `100`, range `0..5000`. |

Path checks resolve the path, follow symlinks with `realpath`, require a directory, and compare with `path.relative` using platform rules. Paths outside a root, `..` escapes, and symlinks that point outside a root are rejected. The root itself is allowed. Only after policy checks does the SDK apply Windows-to-WSL path mapping.

**Writable volume warning:** a writable volume lets sandboxed code modify host files under an allowed root. Point `--root` at a narrow project directory. Read-only volumes are allowed in `--read-only` mode; writable volumes are not.

**Token warning:** `--token` can be visible in process lists. Prefer `SANDBOX_ENGINE_TOKEN`. Tokens are never passed on the auto-start argv; they go to the child environment only, and tokens are redacted from tool errors.

**Secrets:** only secret names are accepted from MCP clients. The daemon injects values and redacts them. Missing names are skipped by the daemon.

**Residual risk:** a local process could swap a symlink between the policy check and the daemon mount (time-of-check to time-of-use). This local-process race is outside the v1 threat model.

**Dynamic roots:** MCP `roots/list` is not supported in v1. Agents must use paths under the startup `--root` flags.

## Session ownership and lifetime

The server keeps an in-memory map of owned sandbox IDs. Only sessions in this map can be used by `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, or continued `sandbox_run`. Unknown IDs return `SANDBOX_NOT_OWNED` without contacting the daemon.

If the daemon returns `NOT_FOUND` (for example, after the idle reaper expires a sandbox), the handle is removed and the tool returns `NOT_FOUND` with a message to start a new sandbox.

Sessions are not persisted. A restarted MCP server starts with an empty list and does not recognize old sandbox IDs. Orphaned daemon sessions are cleaned up by the daemon idle reaper (`--idle-ttl`, default 1800 s; auto-started daemon default 600 s).

## Cancellation

Cancellation uses the standard MCP `notifications/cancelled` notification (the official client sends it when an `AbortSignal` is aborted).

- **Queued call:** removed from that sandbox's queue and returns `CANCELLED`; no daemon call is made and nothing is killed.
- **Active `sandbox_run`:** the server sends `KILL` for that sandbox, stops progress notifications, returns `CANCELLED`, and removes its handle. Pending changes in that sandbox are discarded. Other sandboxes and queued work on them continue.
- **Active `sandbox_diff` / `sandbox_commit`:** the server does not kill the sandbox automatically because commit may have applied changes partially. The in-flight call is allowed to settle; state may be uncertain, and the session remains or is removed only on success/`NOT_FOUND`.
- **Active `sandbox_kill`:** cancellation is a no-op while the kill is in flight; call again if needed.

With the official SDK, a cancelled request has no JSON-RPC response (per MCP cancellation semantics); the server still performs cleanup and kills the active sandbox.

## Auto-start and shutdown

With `--auto-start`, the server pings the endpoint with a 1.5 s timeout. If unreachable and the endpoint is local (`unix:///...` or loopback TCP), it spawns:

```text
sandboxd serve --listen <endpoint> --idle-ttl <auto-start-idle-ttl>
```

The token is passed through the child environment as `SANDBOX_ENGINE_TOKEN` only when configured. The server waits up to 10 s for `PING` (retries every 250 ms). If the child exits before readiness but a daemon answers `PING`, the server adopts that daemon and does **not** own it. If the child stays alive but PING times out, the server kills the child and returns `DAEMON_UNAVAILABLE` with the daemon log tail.

On shutdown from stdin EOF/close, `SIGINT`, or `SIGTERM`, the server kills all owned sandboxes (best effort, bounded to about 3 s), then stops the daemon only if this server started it (`SIGTERM`, wait up to 3 s, then `SIGKILL`). It never stops a daemon it did not start. A second signal forces exit.

## Structured output and progress

Tools declare JSON Schema input and output schemas. `tools/call` returns structured content (`structuredContent`) plus a short text summary in `content`; it does not send a duplicate full JSON payload in text. The summary points clients to `structuredContent`.

If a request includes a progress token, `sandbox_run` coalesces sandbox stdout/stderr chunks into `notifications/progress` messages at most once per `--progress-interval-ms`, then flushes a final batch before returning. Each message is capped at 4096 bytes. Progress stops on cancellation. Without a progress token, no progress notifications are sent.

## Client configuration examples

Replace `<version>` with the package version you use, and use paths that exist on your machine. Examples use environment variables for tokens; do not paste real tokens into shared config files.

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
      "args": ["-y", "sandbox-engine@<version>", "mcp", "--root", "/home/me/projects", "--auto-start"],
      "env": {}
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
      "args": ["-y", "sandbox-engine@<version>", "mcp", "--root", "/home/me/projects"],
      "env": {
        "SANDBOX_ENGINE_TOKEN": "${input:sandboxToken}"
      }
    }
  }
}
```

### Windows + WSL2 (daemon over loopback TCP)

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": [
        "-y",
        "sandbox-engine@<version>",
        "mcp",
        "--root",
        "D:\\proj\\app",
        "--endpoint",
        "tcp://127.0.0.1:7522",
        "--token",
        "<token>"
      ],
      "env": {}
    }
  }
}
```

The root must be a Windows host path under the allowed root; the SDK maps `D:\proj\app` to `/mnt/d/proj/app` for the WSL2 daemon. Prefer `SANDBOX_ENGINE_TOKEN` in `env` instead of `--token`.

### Windows auto-start with the WSL launcher

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": [
        "-y",
        "sandbox-engine@<version>",
        "mcp",
        "--root",
        "D:\\proj\\app",
        "--endpoint",
        "tcp://127.0.0.1:7522",
        "--auto-start",
        "--daemon-bin",
        "D:\\new project\\build\\sandboxd-windows-amd64.exe"
      ],
      "env": {
        "SANDBOX_ENGINE_TOKEN": "<token>"
      }
    }
  }
}
```

The Windows launcher needs its sibling `sandboxd-linux-amd64` binary (or `--wsl-binary`). The token goes to the child process environment only.

## Troubleshooting

| Error | Meaning / Fix |
|---|---|
| `WORKSPACE_NOT_FOUND` | The workspace path does not exist. |
| `POLICY_DENIED` | Path is outside `--root`, a feature flag is missing (`--allow-network`, `--allow-volume`), or `--read-only` blocks commit or a writable volume. |
| `SANDBOX_NOT_OWNED` | The ID is unknown, already committed/killed, or belongs to another server process. Start a new sandbox. |
| `NOT_FOUND` | The daemon no longer has the sandbox (expired, killed, or daemon restarted). Start a new sandbox. |
| `DAEMON_UNAVAILABLE` | No daemon at the endpoint. Start `sandboxd serve ...`, or use `--auto-start` and `--daemon-bin` if needed. |
| `DAEMON_INCOMPATIBLE` | The daemon protocol is not `sandbox-engine/1`. Update the CLI and daemon together. |
| `UNAUTHORIZED` | Missing or wrong token. Check `SANDBOX_ENGINE_TOKEN` or `--token`. |
| `CANCELLED` | The request was cancelled. Active runs kill their sandbox and discard pending changes. |
| `CONFLICT` | The host workspace changed while the sandbox was active; commit was aborted and the sandbox is kept. |
| `INVALID_REQUEST` | Bad arguments, both/neither `code`/`command`, invalid runtime, bad volume path, or oversized wrapper. |

If stdout shows non-JSON text, an MCP client will fail the handshake. Keep logs on stderr and do not print from wrapper scripts on stdout. `SANDBOX_MCP_DEBUG=1` is reserved for future debug logging.
