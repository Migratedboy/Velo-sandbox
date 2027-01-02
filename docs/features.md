# Features

This page lists every major feature in nimpbox. For setup and usage, see the linked docs.

## Core engine

- **IPC daemon (`sandboxd`)** – one framed JSON request per connection over a Unix socket or loopback TCP. Optional shared-token authentication. See [ipc-protocol.md](ipc-protocol.md) and [daemon-flags.md](daemon-flags.md).
- **Session management** – lazy sandbox creation, reuse across runs, `GET_DIFF`, `COMMIT`, `KILL`. Session ids are `sb_` + 16 hex characters. See [idle-reaper.md](idle-reaper.md).
- **Pre-warmed process pool** – after a run, the engine prepares one idle runtime worker for the same runtime, working directory, and limits. Idle workers are already started and blocked on stdin, so they use no CPU. A request that finds one reports `warmHit: true`. See [warm-pool.md](warm-pool.md).
- **Idle session reaper** – reaps idle sessions after `--idle-ttl` seconds (default 1800; 0 disables). Stale session directories older than 24 hours are removed at daemon startup.
- **Host-conflict detection** – detects host workspace changes during a sandbox and returns `CONFLICT`. See [conflict-detection.md](conflict-detection.md).
- **Audit logging** – `--audit-log FILE` appends one JSON audit line per request. See [audit-log.md](audit-log.md).

## Isolation and security (Linux)

- **Namespaces** – user, mount, PID, network, IPC, and UTS through Go `SysProcAttr`. See [isolation.md](isolation.md).
- **Overlayfs workspace** – read-only base lowerdir, writable upperdir, tmpfs scratch, fresh `/proc`. See [cow-filesystem.md](cow-filesystem.md).
- **Landlock LSM** – filesystem allowlist. Read+execute for system/runtime paths; read+write for workspace and scratch; everything else denied. See [isolation.md](isolation.md) and [degraded-fs.md](degraded-fs.md).
- **seccomp-BPF** – denylist of dangerous syscalls; socket domain control; non-native ABIs killed. See [isolation.md](isolation.md).
- **rlimits** – core, file count, file size, CPU, and process limits. See [isolation.md](isolation.md).
- **cgroup v2 limits** – memory, swap, pids, and CPU caps when delegated (auto on systemd/WSL2 hosts). See [cgroups.md](cgroups.md).
- **Clean environment** – only `PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TERM`, and `SANDBOXED` enter the sandbox. Host secrets never enter.
- **Degraded FS fallback** – `--allow-degraded-fs` permits a weaker mask-based fallback when Landlock is unavailable, with a warning per run. Default mode fails closed. See [degraded-fs.md](degraded-fs.md).

## Filesystem (copy-on-write)

- **Snapshot diff** – modified, added, and deleted files, symlinks, directories, whiteouts, and opaque directories. See [cow-filesystem.md](cow-filesystem.md).
- **Commit** – applies changed regular files, symlinks (relative targets inside the workspace), permission modes, and directories; removes deleted entries; destroys the sandbox. See [cow-filesystem.md](cow-filesystem.md).
- **Kill** – discards all sandbox writes.
- **Bounded content** – 256 KiB per file, 4 MiB total; binary files use `contentBase64`; larger content sets `contentOmitted: true`.
- **Symlink safety** – commit refuses absolute targets, escaping targets, symlinked parents, traversal, and non-regular sources.
- **macOS backend** – `sandbox-exec` Seatbelt profile with a writable APFS clone (`cp -cR`, fallback `cp -R`) and the same diff/commit/warm-pool logic. See [macos.md](macos.md).

## Runtimes

- **node** (default), **python**, **bash**. See [runtimes.md](runtimes.md).
- **Additional runtimes** – ruby, php, go, rust, java. Go, Rust, and Java use a file-based execution model. Java source must define `public class Main`, or no public class (saved as `Main.java`). See [runtimes.md](runtimes.md).
- **Aliases** – `node22`, `python3`, `ruby3`, `php8`, and others.

## Networking and volumes

- **Selective network (`networkAllow`)** – allowed outbound targets as `host:port`. Empty means deny all. Linux uses a per-sandbox host-side filtering HTTP/HTTPS CONNECT proxy exposed through `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`. macOS uses Seatbelt. See [network-allow.md](network-allow.md).
- **Persistent volumes (`volumes`)** – mount host directories into the sandbox per run. `readOnly` controls write access. See [volumes.md](volumes.md).
- **Secrets injection (`secrets`)** – secret names from the daemon's secrets provider become `SANDBOX_SECRET_<NAME>`; values are redacted to `***` in stdout/stderr. Use `--secrets-file FILE`. See [secrets.md](secrets.md).

## SDKs and CLI

- **TypeScript SDK** – promise-only client with lazy sandbox creation, `run`, `diff`, `commit`, `kill`, typed results, mapped `SandboxError`, streaming output (`runStream`), Windows/WSL path mapping, and mock-daemon tests. Package `nimpbox`.
- **Python SDK** – synchronous standard-library client with the same operations, snake_case dataclasses, context-manager cleanup, and mock-daemon tests. Package `nimpbox`.
- **`sb` CLI** – `sb run`, `sb ping`, `sb test`, `sb mcp`. Reads code from `-c`, `--file`, positional args, or stdin; writes stdout/stderr through; discards unless `--commit`.
- **Streaming output** – `runStream` calls `onStdout`/`onStderr` as chunks arrive and returns the full accumulated output.
- **Windows/WSL path mapping** – maps `D:\proj\app` to `/mnt/d/proj/app` and `\\wsl.localhost\Ubuntu\...` to `/...`.

## Parallel test runner (`sb test`)

- Discovers Node and Python test files.
- Splits targets across `--shards N` parallel sandboxes.
- Sets `SB_SHARD_*` env vars.
- Writes text, JSON, or JUnit reports.
- Supports `--fail-fast`, timeouts, retries, `--only-failed`, `--dry-run`, `--plan-json`.
- Policy flags: `--root`, `--read-only`, `--allow-volume`, `--allow-network`.
- Signal cleanup.

See [docs/testing.md](testing.md).

## MCP server (stdio)

- Six tools: `sandbox_run` (code or safe command mode), `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, `sandbox_list`, `sandbox_ping`.
- Workspace-root policy, read-only/network/volume flags, session ownership, per-sandbox FIFO queues, cancellation, throttled progress, result bounds.
- Optional auto-start with cleanup.
- Additive daemon `PING.runtimes`.

See [docs/mcp.md](mcp.md) and [docs/mcp-clients.md](mcp-clients.md).

## GitHub Action (CI)

- Composite action (`action.yml`) that runs `sb test` in GitHub Actions.
- Supports Linux, macOS, and Windows (via WSL2) runners.
- Normal mode installs the daemon and SDK from the v0.2.1 release tarball.
- Use-local mode builds from the checked-out repo.
- Windows installs an Ubuntu WSL2 distro from a rootfs tarball and sets it as default.
- Documented supported runners and requirements in [docs/github-action.md](github-action.md).

## Platform support

- **Linux** – native, with namespaces, Landlock, seccomp, cgroups.
- **macOS** – Seatbelt backend, exercised on GitHub Actions `macos-latest`.
- **Windows** – via WSL2 through `sandboxd.exe serve`; native Windows kernel isolation is not implemented. See [windows-wsl.md](windows-wsl.md).

## Observability

- **`SANDBOX_DEBUG=1`** – helper/seccomp diagnostics on sandbox stderr, returned in `RunResult.stderr`.
- **Warnings array in `RunResult`** – cgroup fallback, degraded FS, macOS Seatbelt warning.
- **`--audit-log`** – JSON audit lines per request. See [audit-log.md](audit-log.md).

## Detailed documentation

- [isolation.md](isolation.md) – Linux namespaces, Landlock, seccomp, rlimits, cgroups, clean env.
- [cow-filesystem.md](cow-filesystem.md) – copy-on-write flow, supported entries, commit safety, bounds.
- [warm-pool.md](warm-pool.md) – pre-warmed process pool.
- [runtimes.md](runtimes.md) – supported runtimes and aliases.
- [volumes.md](volumes.md) – persistent volumes.
- [secrets.md](secrets.md) – secrets injection.
- [streaming.md](streaming.md) – streaming output.
- [network-allow.md](network-allow.md) – selective network.
- [windows-wsl.md](windows-wsl.md) – Windows/WSL2 path.
- [macos.md](macos.md) – macOS backend.
- [conflict-detection.md](conflict-detection.md) – host-conflict detection.
- [idle-reaper.md](idle-reaper.md) – idle session reaper.
- [audit-log.md](audit-log.md) – audit logging.
- [degraded-fs.md](degraded-fs.md) – degraded filesystem fallback.
- [cgroups.md](cgroups.md) – cgroup v2 delegation.
- [ipc-protocol.md](ipc-protocol.md) – IPC protocol.
- [daemon-flags.md](daemon-flags.md) – daemon flags and environment.
- [security-model.md](security-model.md) – security model and limitations.
- [performance.md](performance.md) – performance measurements.
- [testing.md](testing.md) – parallel test runner.
- [sharding-discovery.md](sharding-discovery.md) – target discovery and sharding.
- [sharding-env.md](sharding-env.md) – shard environment variables.
- [sharding-reports.md](sharding-reports.md) – reports.
- [sharding-policy.md](sharding-policy.md) – policy and roots.
- [sharding-options.md](sharding-options.md) – options.
- [sharding-execution.md](sharding-execution.md) – execution and cleanup.
- [mcp.md](mcp.md) – MCP server.
- [mcp-policy.md](mcp-policy.md) – policy flags and path checks.
- [mcp-autostart.md](mcp-autostart.md) – auto-start and shutdown.
- [mcp-cancellation.md](mcp-cancellation.md) – cancellation.
- [mcp-sessions.md](mcp-sessions.md) – session ownership.
- [mcp-progress.md](mcp-progress.md) – structured output and progress.
- [mcp-clients.md](mcp-clients.md) – MCP client setup.
- [github-action.md](github-action.md) – GitHub Action.

## Security model

See [security-model.md](security-model.md).