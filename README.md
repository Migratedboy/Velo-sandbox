# nimpbox

<p align="center">
  <img src="assets/logo.png" alt="nimpbox logo" width="180">
</p>

<p align="center">
  <img src="assets/hero.gif" alt="nimpbox animated banner" width="100%">
</p>

Local, zero-config, ephemeral sandbox engine for AI coding agents. The core daemon is Go. It ships TypeScript and Python SDKs and an `sb` CLI. The design target is local execution with copy-on-write isolation, strict default security, and millisecond warm-start latency.

**Target platforms:** Linux (native), macOS (Seatbelt), Windows via WSL2.  
**SDKs:** TypeScript / Node.js (`sdk/typescript`, package `nimpbox`, promise-only) and Python (`sdk/python`, package `nimpbox`, synchronous). The npm package also installs the `sb` CLI and the `sandbox-mcp` stdio MCP server.  
**Status:** MVP starter. See [Verified vs. not verified](#verified-vs-not-verified) before you rely on it for hostile code.

---

## What is implemented

- **IPC daemon (`sandboxd`)** – one framed JSON request per connection over a Unix socket or loopback TCP. Optional shared-token authentication.
- **Linux isolation** – namespaces through Go `SysProcAttr`: user, mount, PID, network, IPC, and UTS. Overlayfs workspace with a read-only base, tmpfs scratch, Landlock filesystem allowlist, seccomp-BPF denylist, rlimits, and cgroup v2 limits. On systemd hosts (including WSL2), `serve` re-execs once in a user systemd scope and delegates a cgroup under `app.slice`; helpers enter the leaf with `clone3(CLONE_INTO_CGROUP)`.
- **Copy-on-write workflow** – first `RUN` creates a sandbox and overlays the workspace. Each `RUN` returns `fileDiffs` (cumulative pending changes). `GET_DIFF` reads them without touching the host. `COMMIT` applies changed regular files, symlinks (relative targets inside the workspace), permission modes, and directories; removes deleted entries; and destroys the sandbox. `KILL` discards everything.
- **Pre-warmed process pool** – after a run, the engine prepares one idle runtime worker for the same runtime, working directory, and limits. Idle workers are already started and blocked on stdin (`read(2)`), so they use no CPU. A request that finds one has `warmHit: true`.
- **macOS backend** – `sandbox-exec` Seatbelt profile with a writable APFS clone (`cp -cR`, fallback `cp -R`) and the same snapshot diff/commit/warm-pool logic.
- **Windows path** – `sandboxd.exe serve` launches and supervises the Linux daemon inside WSL2. It finds a sibling `sandboxd-linux-<arch>` binary (or `--wsl-binary`), finds or installs a real Linux Node.js for the Node runtime, passes the token through `WSLENV`, maps a Windows `--state-dir` to `/mnt/<drive>`, and exposes the daemon on `tcp://127.0.0.1:7522` through WSL2 localhost forwarding. Windows SDKs and the CLI map `D:\proj\app` to `/mnt/d/proj/app` and `\\wsl.localhost\Ubuntu\...` to `/...`.
- **TypeScript SDK + `sb` CLI** – lazy sandbox creation, `run`, `diff`, `commit`, `kill`, typed results, mapped `SandboxError`, Windows/WSL path mapping, and mock-daemon tests. The npm package installs `sb` (`sb run`, `sb ping`, `sb test`, `sb mcp`) and `sandbox-mcp`.
- **Parallel test runner (`sb test`)** – discovers Node and Python test files, splits targets across `--shards N` parallel sandboxes, sets `SB_SHARD_*` env vars, and writes text, JSON, or JUnit reports. Supports `--fail-fast`, timeouts, retries, `--only-failed`, `--dry-run`, `--plan-json`, policy flags (`--root`, `--read-only`, `--allow-volume`, `--allow-network`), and signal cleanup. Tests never commit. See [docs/testing.md](docs/testing.md).
- **MCP server (stdio)** – six tools: `sandbox_run` (code or safe command mode), `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, `sandbox_list`, and `sandbox_ping`. Includes workspace-root policy, read-only/network/volume flags, session ownership, per-sandbox FIFO queues, cancellation, throttled progress, result bounds, optional auto-start with cleanup, and additive daemon `PING.runtimes`. See [docs/mcp.md](docs/mcp.md).
- **Python SDK** – synchronous standard-library client with the same operations, snake_case dataclasses, context-manager cleanup, Windows/WSL path mapping, and mock-daemon tests (`sdk/python`).
- **Newer features** – persistent volumes (`volumes`), secrets injection (`secrets` + `--secrets-file`, values redacted to `***`), streaming output (`runStream`), selective network (`networkAllow`), and additional runtimes (`ruby`, `php`, `go`, `rust`, `java`).

---

## Documentation

- [Features (complete list)](docs/features.md)

### SDKs
- [TypeScript SDK](sdk/typescript/README.md)
- [Python SDK](sdk/python/README.md)

### Core engine
- [IPC protocol](docs/ipc-protocol.md)
- [Daemon flags and environment](docs/daemon-flags.md)
- [Isolation (Linux)](docs/isolation.md)
- [Copy-on-write filesystem](docs/cow-filesystem.md)
- [Pre-warmed process pool](docs/warm-pool.md)
- [Runtimes](docs/runtimes.md)
- [Volumes](docs/volumes.md)
- [Secrets](docs/secrets.md)
- [Streaming output](docs/streaming.md)
- [Selective network (`networkAllow`)](docs/network-allow.md)
- [Windows / WSL2](docs/windows-wsl.md)
- [macOS backend](docs/macos.md)
- [Host-conflict detection](docs/conflict-detection.md)
- [Idle session reaper](docs/idle-reaper.md)
- [Audit logging](docs/audit-log.md)
- [Degraded filesystem fallback](docs/degraded-fs.md)
- [cgroup v2 delegation](docs/cgroups.md)
- [Security model](docs/security-model.md)
- [Performance measurements](docs/performance.md)

### Parallel test runner (`sb test`)
- [Overview](docs/testing.md)
- [Options](docs/sharding-options.md)
- [Target discovery and sharding](docs/sharding-discovery.md)
- [Shard environment](docs/sharding-env.md)
- [Execution and cleanup](docs/sharding-execution.md)
- [Reports](docs/sharding-reports.md)
- [Policy and roots](docs/sharding-policy.md)

### MCP server (`sandbox-mcp` / `sb mcp`)
- [Overview](docs/mcp.md)
- [Client setup](docs/mcp-clients.md)
- [Policy flags and path checks](docs/mcp-policy.md)
- [Auto-start and shutdown](docs/mcp-autostart.md)
- [Cancellation](docs/mcp-cancellation.md)
- [Session ownership](docs/mcp-sessions.md)
- [Structured output and progress](docs/mcp-progress.md)

### CI and roadmap
- [GitHub Action](docs/github-action.md)
- [Roadmap: agent and CI integrations](docs/roadmap-agent-ci.md)
- [Phase plans: five implementation documents](docs/plan/README.md)
- [Live smoke, benchmark, and stress scripts](scripts/)

---

## Architecture

```
┌──────────────────────────────┐
│  AI agent / app (Node.js)    │
│  import { Sandbox } ...      │
└──────────────┬───────────────┘
               │ 4-byte length + JSON frame
               │ unix:///tmp/sandbox-engine.sock
               │ or tcp://127.0.0.1:7522 (WSL2)
┌──────────────▼───────────────┐
│  sandboxd (Go)               │
│  protocol → engine → session │
│  sessions map + warm pool    │
└──────────────┬───────────────┘
               │ re-exec helper with namespace flags
┌──────────────▼───────────────────────────────────────┐
│  sandboxd __sandbox-child (one process per worker)   │
│  namespaces: user, mount, PID, net, IPC, UTS         │
│  mount overlay(workspace RO + upper RW)              │
│  mount scratch + /tmp tmpfs; mount fresh /proc       │
│  bind proxy socket; Landlock → rlimits → seccomp     │
│  helper is PID 1; forks runtime child (node - ...)   │
│  bridge: 127.0.0.1:8118 → /tmp/sandbox-proxy.sock    │
└──────────────────────────────────────────────────────┘
```

### CoW filesystem flow

```
Host workspace (read-only lowerdir)
        │
        ├── overlay mount inside sandbox mount namespace
        │       ├── lowerdir = host workspace  (never written)
        │       ├── upperdir = <state>/sessions/<id>/upper  (tmpfs by default)
        │       └── workdir  = <state>/sessions/<id>/work
        │
        ├── RUN code in merged workspace, cwd = project subdirectory
        │
        ├── diff: overlay-aware snapshot vs host workspace
        │       files (SHA-256 + mode), symlinks, directories, whiteouts, opaque dirs
        │       modified / added / deleted  → FileDiff[]
        │
        ├── COMMIT: atomic file/symlink writes, directory create/remove, chmod
        │           deletes removed entries, then removes session
        └── KILL:   kill workers, remove upper/merged/scratch → writes gone
```

On macOS the lower/upper pair is replaced by one APFS clone directory (`sessions/<id>/work`). Diff compares the clone with the original tree with the same snapshot logic. Commit writes files and symlinks atomically, updates modes, and creates/removes directories.

### Linux isolation layers

| Layer | What it does |
|-------|--------------|
| User namespace | Maps container UID/GID 0 to the daemon's host UID/GID. No real root. `setgroups` disabled. |
| Mount namespace | Private mounts. Overlay workspace, 64 MiB tmpfs scratch, fresh `/proc` for the new PID namespace. `nosuid`/`nodev`; scratch is also `noexec`. |
| PID namespace | The helper is PID 1 and supervises the runtime child. When PID 1 exits, the kernel kills every process in the namespace. |
| Network namespace | Loopback-only namespace. With `networkAllow`, a per-sandbox host filtering proxy socket is bind-mounted at `/tmp/sandbox-proxy.sock`, and an in-sandbox bridge listens on `127.0.0.1:8118`; `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (upper and lower case) point to it. Only proxy-aware clients are filtered; raw sockets bypass the allow list. Without `networkAllow`, no proxy env is set and `AF_INET`/`AF_INET6` sockets are denied. |
| IPC / UTS namespace | Isolated SysV/POSIX IPC and hostname (`sandbox`). |
| Landlock LSM | Filesystem allowlist. Read+execute: `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`, `/proc`, `/sys`, and the runtime prefix (for example an NVM Node install). Read+write: overlay workspace and scratch. Read/write files under `/dev`. `/tmp` is a private tmpfs with execute-only traversal plus access to `/tmp/sandbox-proxy.sock`. Everything else is denied, including `$HOME`, `~/.ssh`, `~/.aws`, and `.env` files outside the workspace. |
| seccomp-BPF | Allows `socket(2)` only for `AF_UNIX` (local pipes/sockets) unless `networkAllow` is set (then `AF_INET`/`AF_INET6` are also allowed); returns `EPERM` for other domains. Allows local socket operations (`connect`, `bind`, `listen`, `accept*`, `send*`, `recv*`, `setsockopt`, `getsockopt`, `shutdown`) so runtimes such as Node.js can use piped stdio and Unix sockets. Still returns `EPERM` for mount/namespace changes, `ptrace`, `process_vm_*`, `kcmp`, `bpf`, `perf_event_open`, `userfaultfd`, `keyctl`/`add_key`/`request_key`, module/kexec/reboot/swap/time changes, `open_by_handle_at`, the new mount API, `io_uring_*`, `pidfd_getfd`, and `mknod`/`mknodat` (`ioperm`/`iopl` on amd64). Non-native syscall ABIs are killed. |
| rlimits | `RLIMIT_CORE=0`, `RLIMIT_NOFILE=256`, `RLIMIT_FSIZE=256 MiB`, `RLIMIT_CPU≈timeout+1s`, `RLIMIT_NPROC=host task count + maxProcesses × 64 + 256` (shared per-UID fallback budget; the strict per-sandbox cap is cgroup `pids.max`). |
| cgroup v2 (when delegated) | Auto-delegated under the user systemd `app.slice` when possible. `memory.max=512 MiB` default, `memory.swap.max=0`, `memory.oom.group=1`, `pids.max=64` default, `cpu.max=1.0 core` default, `cpu.max.burst=quota/2` (50 ms credit at 1 core). Helpers enter the leaf through `clone3(CLONE_INTO_CGROUP)`. |

**Clean environment:** the runtime gets only `PATH` (runtime directory plus system paths), `HOME` (overlay workspace), `TMPDIR`/`TMP`/`TEMP` (scratch tmpfs), `LANG`, `LC_ALL`, `TERM=dumb`, and `SANDBOXED=1`. When `networkAllow` is set, the proxy environment variables are added. Host environment variables (API keys, cloud credentials) do not enter the sandbox.

**Defaults**

| Limit | Default | Allowed |
|-------|---------|---------|
| `timeoutMs` | 5000 | 10 – 120000 |
| `maxMemoryMiB` | 512 | 32 – 8192 |
| `maxCpuCores` | 1.0 | 0.1 – 8.0 |
| max processes | 64 | daemon flag `--max-processes`, 1–4096 |
| max code size | 1 MiB | fixed |
| stdout / stderr | 1 MiB each, then `truncated: true` | fixed |
| diff content | 256 KiB per file, 4 MiB total; binary files use `contentBase64`, larger content gets `contentOmitted: true` | fixed |

---

## Repository layout

```
.
├── cmd/sandboxd/
│   ├── main.go                     # dispatch / version / usage / hidden __sandbox-child
│   ├── serve_unix.go               # Linux/macOS serve + systemd cgroup scope re-exec
│   └── serve_windows.go            # Windows WSL2 launcher, path mapping, WSLENV token
├── internal/
│   ├── protocol/                   # framed JSON request/response schema + tests
│   ├── daemon/                     # listener, dispatch, token auth + tests
│   └── engine/
│       ├── engine.go               # Engine interface, defaults, validation
│       ├── runtime.go              # node/python/bash/ruby/php/go/rust/java resolution + clean env
│       ├── pool.go                 # pre-warmed idle worker pool
│       ├── diff.go                 # snapshot diff, modes/symlinks/dirs, bounded content, atomic commit
│       ├── diff_linux.go           # overlay upper reader: whiteouts, opaque directories
│       ├── diff_unix_test.go       # extended diff/commit tests
│       ├── engine_linux.go         # sessions, cgroups, helper launch
│       ├── helper_linux.go         # namespace child: mounts, Landlock, rlimits, seccomp
│       ├── landlock_linux.go       # Landlock ruleset (raw syscalls)
│       ├── seccomp_linux.go        # BPF filter builder; per-arch syscall tables
│       ├── cgroup_linux.go         # cgroup v2 auto-delegation, leaf setup, fallback warning
│       ├── engine_darwin.go        # Seatbelt + APFS clone backend
│       ├── engine_windows.go       # internal unsupported guard; serve uses WSL2 launcher
│       └── state_*.go              # default state dir per OS
├── sdk/typescript/
│   ├── src/{sandbox,client,types,errors,index,cli}.ts   # SDK + sb CLI
│   ├── test/{sdk,cli}.test.ts      # mock-daemon SDK and CLI tests
│   └── package.json, tsconfig*.json
├── sdk/python/
│   ├── src/sandbox_engine/{client,types,errors,__init__}.py
│   ├── tests/test_sdk.py           # mock-daemon tests
│   └── pyproject.toml, README.md
├── scripts/
│   ├── live-smoke.mjs              # Linux/WSL end-to-end checks
│   ├── live-node-smoke.mjs         # Node runtime end-to-end checks
│   ├── live-python-smoke.py        # Python SDK end-to-end checks
│   ├── live-cgroup-smoke.py        # live cgroup memory/CPU/pids enforcement
│   ├── live-degraded-smoke.py      # Landlock-degraded masks and fail-closed mode
│   ├── live-fs-smoke.py            # binary/mode/symlink/dir/opaque commit + rollback
│   ├── bench-warm.mjs              # warm vs. cold latency sampling
│   └── stress-100.mjs              # 100 parallel sandbox stress test
├── go.mod
└── README.md
```

---

## Quick start

### Build

```bash
go build -o build/sandboxd ./cmd/sandboxd
cd sdk/typescript && npm install && npm run build
```

Cross-compile outputs used in this repo:

```bash
GOOS=linux  GOARCH=amd64 go build -o build/sandboxd-linux-amd64 ./cmd/sandboxd
GOOS=darwin GOARCH=arm64 go build -o build/sandboxd-darwin-arm64 ./cmd/sandboxd
GOOS=windows GOARCH=amd64 go build -o build/sandboxd-windows-amd64.exe ./cmd/sandboxd
```

### Linux

```bash
./build/sandboxd serve --listen unix:///tmp/sandbox-engine.sock
```

```ts
import { Sandbox } from "nimpbox";

const sb = new Sandbox({ workspace: process.cwd(), runtime: "node" });
const result = await sb.run("const fs = require('node:fs'); fs.writeFileSync('out.txt', 'ok\\n'); console.log('done');");
console.log(result.exitCode, result.stdout, result.fileDiffs);
await sb.commit(); // or await sb.kill() to discard
```

### Windows + WSL2 (the supported Windows path)

From Windows, start the daemon with the sibling Linux binary in the same folder:

```powershell
.\build\sandboxd-windows-amd64.exe serve --listen tcp://127.0.0.1:7522 --token $env:SANDBOX_ENGINE_TOKEN
```

`sandboxd.exe serve` finds `sandboxd-linux-amd64` (or `sandboxd-linux-<arch>`) next to itself, converts its path to `/mnt/...`, and runs it inside the default WSL2 distro (or `--wsl-distro NAME`). Use `--wsl-binary` for another Linux binary, and `--state-dir D:\...` to choose state storage. The token passes through `WSLENV`, not the Linux command line.

For a large workspace on `/mnt/d`, the first snapshot can be slow. A Windows-side Bash run with the whole project root took about 10.7 s, so the default 10 s run timeout expired; pass `--timeout-ms` or use a smaller workspace.

For the Node runtime, the launcher finds a real Linux `node` binary in WSL before it starts the daemon. It checks common locations (`~/.local/node/bin`, `~/.local/bin`, nvm, fnm, volta, mise, asdf, nodenv, `/usr/bin`, `/usr/local/bin`, and the WSL `PATH`) and rejects Windows `node.exe` and symlinks that resolve under `/mnt`. If none exists, it downloads Node.js 22.15.0 for the WSL architecture from nodejs.org, verifies the SHA-256 checksum, and installs it once at `~/.local/share/sandbox-engine/node`. Use `--wsl-node PATH` (or `SANDBOX_ENGINE_WSL_NODE`) to pick a specific Linux binary. If the download fails, the daemon still starts for Bash and Python and prints a warning.

Or run the Linux daemon manually inside WSL2 (Ubuntu in this repo's tests):

```bash
# Put a native Linux node/python3 on PATH. Do not let `node` resolve to Windows node.exe.
export PATH="$HOME/.local/node/bin:$PATH"   # or any Linux Node install
./sandboxd serve --listen tcp://127.0.0.1:7522 --token "$SANDBOX_ENGINE_TOKEN"
```

From Windows Node.js:

```ts
import { Sandbox } from "nimpbox";

const sb = new Sandbox({
  workspace: "D:\\proj\\app", // SDK maps it to /mnt/d/proj/app
  token: process.env.SANDBOX_ENGINE_TOKEN,
  // endpoint defaults to tcp://127.0.0.1:7522 on win32
});
const result = await sb.run("console.log('hello from WSL2')");
await sb.kill();
```

- The Windows SDK defaults to `tcp://127.0.0.1:7522`; Linux/macOS default to `unix:///tmp/sandbox-engine.sock`.
- WSL2 localhost forwarding was verified in this environment.
- If you pass a WSL path from Windows (`/home/me/proj`), the SDK leaves it unchanged. If you pass `\\wsl.localhost\Ubuntu\home\me\proj`, it maps to `/home/me/proj`.
- `sandboxd.exe serve` is a Windows launcher; the sandbox itself runs in WSL2. Native Windows kernel isolation is not implemented.
- On systemd hosts, Linux `serve` enters a user systemd scope automatically and delegates a cgroup under `app.slice`. On WSL2 this enables kernel-enforced RAM, CPU, and PID caps without manual setup or root.

### macOS

```bash
./build/sandboxd-darwin-arm64 serve --listen unix:///tmp/sandbox-engine.sock
```

The daemon requires `/usr/bin/sandbox-exec`. It clones the workspace with `cp -cR` (APFS copy-on-write) and falls back to `cp -R`. This backend compiles for `darwin/arm64` and `darwin/amd64` and is now exercised on real macOS hardware (GitHub Actions `macos-latest`, arm64) by `.github/workflows/ci.yml`: Go tests, `go vet`, the TypeScript and Python SDK tests, and `scripts/live-macos-smoke.mjs` all pass there. The smoke covers Bash, Python, and Node runs, piped stdio, network blocking, host-secret blocking, timeout, commit, rollback, plus volumes, secrets, streaming, and networkAllow.

**macOS volume note:** volumes are linked into the work clone at `sandboxPath` (symlink), so code reads and writes them at `sandboxPath` just like on Linux. The Seatbelt profile also allowlists `hostPath` for the case where the sandbox resolves the link. `readOnly` controls write access.

---

## SDK API (promise-only)

```ts
import { Sandbox, SandboxError } from "nimpbox";

const sb = new Sandbox({ workspace: "/path/to/project", runtime: "node" });

const run = await sb.run("console.log('hello')");        // creates the sandbox lazily
const later = await sb.run("console.log('again')");       // reuses the same sandbox
const diff = await sb.diff();                             // inspect pending changes
console.log(run.stdout, run.fileDiffs, later.warmHit);
await sb.commit();                                        // or: await sb.kill()
```

### Constructor options (`SandboxOptions`)

| Option | Meaning |
|--------|---------|
| `workspace` | Host workspace. Required. Read-only base. |
| `runtime` | `"node"` (default), `"python"`, `"bash"`, `"ruby"`, `"php"`, `"go"`, `"rust"`, `"java"`, or an alias such as `node22`, `python3`, `ruby3`, `php8`. Go, Rust, and Java use a file-based execution model (source is written to a temp file and compiled/run). Java source must define a `public class Main`, or no public class (the runtime saves the source as `Main.java`). |
| `cwd` | Relative working directory inside the workspace. Default `"."`. |
| `timeoutMs`, `maxMemoryMiB`, `maxCpuCores` | Per-run limits; omitted values use daemon defaults. |
| `env` | Extra environment variables merged on top of the sandbox's clean base env. Keys must be valid POSIX variable names. Host env is never inherited. |
| `volumes` | Mount host directories into the sandbox (per run). Each entry: `{ hostPath, sandboxPath, readOnly? }`. `sandboxPath` must be relative. On Linux the host path is bind-mounted at `sandboxPath` inside the workspace. On macOS the host directory is linked at `sandboxPath` (symlink) and the host path is also allowlisted; `readOnly` controls write access. |
| `secrets` | Secret names to inject from the daemon's secrets provider (per run). Each name becomes `SANDBOX_SECRET_<NAME>` in the sandbox env. Values are redacted to `***` in stdout/stderr. |
| `networkAllow` | Allowed outbound targets as `host:port` (per run). Empty means deny all. On macOS, enforced by Seatbelt; Seatbelt only accepts `*` or `localhost` as the host, loopback IPs are normalized to `localhost`, and other hosts/IPs are ignored with a warning. On Linux, a host-side filtering HTTP/HTTPS CONNECT proxy is exposed to the sandbox through `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (set to `http://127.0.0.1:8118`); the proxy's Unix socket is bind-mounted into the sandbox at `/tmp/sandbox-proxy.sock`. Each sandbox has its own host-side proxy socket and allow file under its session directory, so concurrent sandboxes do not share an allow list. Only proxy-aware clients are filtered: programs that ignore these env vars (or use raw sockets) bypass it. The proxy covers CONNECT (HTTPS) and plain HTTP forwarding. |
| `endpoint` | `unix:///path` or `tcp://127.0.0.1:port`. |
| `socketPath` | Alias that becomes `unix://` + path. |
| `token` | Shared token for TCP endpoints. Falls back to `SANDBOX_ENGINE_TOKEN`. |
| `requestTimeoutMs` | Client socket timeout. Default: `max(10s, runTimeout + 5s)` for `RUN`; 30s for diff/commit; 5s for kill. |
| `pathStyle` | `"auto"` (default), `"posix"`, or `"windows"`. Controls Windows/WSL path mapping. |

### Methods

| Method | Description |
|--------|-------------|
| `run(code, options?)` / `run(options)` | Run code. First call creates the sandbox and sends `workspace`; later calls send `sandboxId`. Returns `RunResult`. |
| `runStream(code, options?)` / `runStream(options, { onStdout?, onStderr? })` | Run code with streaming output. Calls `onStdout`/`onStderr` as chunks arrive. The returned `RunResult` also contains the full accumulated stdout/stderr. |
| `diff()` | `GET_DIFF` for the active sandbox. Returns `{ sandboxId, files }`. |
| `commit()` | `COMMIT`. Applies changed files, symlinks, modes, and directories to the host and destroys the sandbox. Clears `sb.id`. |
| `kill()` | `KILL`. Discards all sandbox writes. Idempotent. |
| `sb.id` | Current sandbox id, or `undefined` before the first run or after commit/kill. |

### `RunResult`

```ts
interface RunResult {
  sandboxId: string;
  stdout: string;
  stderr: string;
  exitCode: number;       // 124 = timeout, 128+signal = killed by signal
  durationMs: number;     // wall time from acquire/spawn to process exit, excludes client IPC and diff
  timedOut: boolean;
  truncated: boolean;     // stdout or stderr hit the 1 MiB cap
  warmHit: boolean;       // true when a pre-warmed worker was used
  warnings: string[];     // e.g. cgroup fallback, degraded FS, macOS Seatbelt warning
  fileDiffs: FileDiff[];  // cumulative pending changes in this sandbox
}
```

`FileDiff` is `{ path, change: "added" | "modified" | "deleted", kind?: "file" | "symlink" | "directory", mode?, size?, target?, content?, contentBase64?, contentOmitted? }`. `mode` is octal permission text such as `"0755"`. Binary files within the limit use `contentBase64`; larger entries set `contentOmitted: true`. Symlinks carry `target`.

Errors reject with `SandboxError` (`err.code`, `err.message`, `err.requestId`). Codes include `INVALID_REQUEST`, `BAD_REQUEST`, `NOT_FOUND`, `UNSUPPORTED`, `SANDBOX_SETUP`, `UNAUTHORIZED`, `IO_ERROR`, `TIMEOUT`, `CONNECTION_ERROR`, `INTERNAL`, `CONFLICT`.

---

## IPC protocol

Transport: one request per connection. Frame = 4-byte big-endian length + UTF-8 JSON. Maximum frame = 16 MiB.

```jsonc
// Request
{
  "reqId": "uuid",
  "op": "RUN",                         // RUN | GET_DIFF | COMMIT | KILL | PING
  "payload": { /* op-specific */ },
  "token": "optional shared secret"
}

// Response
{ "reqId": "uuid", "ok": true, "payload": { /* result */ } }
{ "reqId": "uuid", "ok": false, "error": { "code": "SANDBOX_SETUP", "message": "..." } }
```

```jsonc
// RUN payload
{
  "sandboxId": "sb_...",      // omit on first run
  "workspace": "/abs/path",   // required on first run
  "code": "console.log(1)",
  "runtime": "node",          // node | python | bash
  "cwd": "subdir",            // relative, checked to stay inside workspace
  "timeoutMs": 5000,
  "maxMemoryMiB": 512,
  "maxCpuCores": 1.0,
  "env": { "FOO": "bar" },
  "volumes": [{ "hostPath": "/host/dir", "sandboxPath": "vol", "readOnly": false }],
  "secrets": ["API_KEY"],
  "networkAllow": ["example.com:443"]
}

// RUN result
{
  "sandboxId": "sb_...",
  "stdout": "...", "stderr": "...",
  "exitCode": 0, "durationMs": 1.53,
  "timedOut": false, "truncated": false, "warmHit": true,
  "warnings": ["..."],
  "fileDiffs": [
    { "path": "a.txt", "change": "modified", "kind": "file", "mode": "0644", "size": 10, "content": "..." },
    { "path": "link", "change": "added", "kind": "symlink", "target": "a.txt" },
    { "path": "empty", "change": "added", "kind": "directory", "mode": "0755" }
  ]
}

// GET_DIFF / COMMIT payload: { "sandboxId": "sb_..." } → { "sandboxId": "...", "files": [...] }
// KILL payload:             { "sandboxId": "sb_..." } → { "sandboxId": "...", "killed": true }
// PING payload:             none                      → { "version": "0.2.1", "platform": "linux", "protocol": "sandbox-engine/1" }
```

Session ids are random (`sb_` + 16 hex characters). Unknown sandbox ids return `NOT_FOUND` for diff/commit; `kill()` treats that as already discarded.

---

## Daemon flags and environment

```text
sandboxd serve
  --listen ENDPOINT          default: unix:///tmp/sandbox-engine.sock (unix), tcp://127.0.0.1:7522 (Windows launcher)
  --state-dir DIR            Linux default: /dev/shm/sandbox-engine-<uid> (tmpfs), else user cache dir; Windows launcher maps a Windows path to /mnt/<drive>
  --token SECRET             shared auth token (or SANDBOX_ENGINE_TOKEN)
  --warm-pool-size N         default 1; 0 disables
  --max-processes N          default 64, range 1–4096
  --allow-degraded-fs        permit path-mask fallback without Landlock
  --secrets-file FILE        JSON file mapping secret names to values (Unix and Windows/WSL paths)
  --audit-log FILE           Append one JSON audit line per request to this file

Windows serve flags (sandboxd.exe):
  --wsl-distro NAME          WSL distro (default: WSL default; env SANDBOX_ENGINE_WSL_DISTRO)
  --wsl-binary PATH          Linux sandboxd in WSL or Windows path to it (default: sibling sandboxd-linux-<arch>, else `sandboxd` in WSL PATH; env SANDBOX_ENGINE_WSL_BINARY)
  --wsl-node PATH            Linux Node.js binary in WSL or Windows path to it (default: auto-find a Linux node, else install Node.js 22.15.0 once; env SANDBOX_ENGINE_WSL_NODE)
```

Environment: `SANDBOX_ENGINE_ENDPOINT`, `SANDBOX_ENGINE_TOKEN`, `SANDBOX_ENGINE_CGROUP_ROOT` (override delegated cgroup v2 parent), `SANDBOX_DEBUG=1` (helper/seccomp diagnostics on sandbox stderr, returns in `RunResult.stderr`), and `SANDBOX_ENGINE_FORCE_DEGRADED_FS=1` (test only: treat Landlock as unavailable; still requires `--allow-degraded-fs` or setup fails closed).

## Client CLI (`sb`)

The npm package installs a small CLI, `sb`:

```bash
sb run --workspace . --runtime node "console.log('hello')"
sb run --workspace . --runtime bash --commit "printf 'x\\n' > out.txt"
echo "print(6 * 7)" | sb run --workspace . --runtime python
sb run --workspace ./proj --runtime node --json "console.log('hi')"
sb ping --endpoint tcp://127.0.0.1:7522 --token "$SANDBOX_ENGINE_TOKEN"
```

`sb run` reads code from `-c/--code`, `--file PATH`, positional arguments, or stdin. It writes runtime stdout and stderr through, and discards changes unless `--commit` is set. `--json` prints `{ "run": ..., "commit": ... }` with `commit: null` on discard. The exit code is the runtime exit code; client or daemon errors exit 2. Run `sb help` for options. From Git Bash with a WSL POSIX path, prefix `MSYS_NO_PATHCONV=1` or pass a Windows drive path.

`sb test -w . --shards 4 -- node --test` runs tests in parallel sandboxes and prints a summary. Use `--reporter json|junit --output FILE` for machine-readable reports. See [docs/testing.md](docs/testing.md).

### MCP server

The package also installs `sandbox-mcp`, and `sb mcp` runs the same stdio server:

```bash
sandbox-mcp --root /home/me/projects --endpoint unix:///tmp/sandbox-engine.sock
sb mcp --root /home/me/projects --read-only --auto-start
```

It exposes six tools: `sandbox_run`, `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, `sandbox_list`, and `sandbox_ping`. See [docs/mcp.md](docs/mcp.md) for tool inputs, policy flags, cancellation and auto-start behavior, troubleshooting, and client configurations for Claude Desktop, Cursor, VS Code, and Windows/WSL2.

### cgroup v2 delegation

On Linux, `serve` resolves a writable cgroup v2 parent in this order:

1. `SANDBOX_ENGINE_CGROUP_ROOT` if set.
2. A delegated cgroup root under the user's systemd `app.slice`: `.../user@<uid>.service/app.slice/sandbox-engine-<uid>`. On WSL2 and other systemd hosts, `serve` re-execs once through `systemd-run --user --scope -p Delegate=yes` so the daemon's current cgroup is user-owned and the kernel allows child migration. It enables `cpu`, `memory`, and `pids` in `app.slice` and the delegated root.
3. The daemon's current cgroup directory as a fallback.

Each worker gets a fresh leaf `sandbox-engine-<session>-<n>` with `memory.max`, `memory.swap.max`, `memory.oom.group`, `pids.max`, `cpu.max`, and `cpu.max.burst`. The helper is forked directly into the leaf with `clone3(CLONE_INTO_CGROUP)` (Linux 5.7+), so there is no attach race.

If no writable/delegated parent is available, the run carries a warning in `RunResult.warnings` and falls back to rlimits and wall-clock timeout. The WSL2 implementation and kernel enforcement are live-tested by `scripts/live-cgroup-smoke.py`.

---

## Security model and known limitations

- **Not a VM boundary.** A kernel bug could escape namespaces/Landlock/seccomp. For targeted, high-risk code, use a microVM backend. The macOS path has a microVM fallback on the roadmap; it is not in this starter.
- **macOS Seatbelt is weaker.** `sandbox-exec` is deprecated. The profile allowlists reads/exec for system/runtime paths plus the cloned workspace and scratch, denies network, and restricts writes to the clone/scratch. RAM and CPU caps are not hard-enforced; every macOS run returns a warning saying so. The backend is now executed on real macOS hardware in CI (GitHub Actions `macos-latest`): Go tests, SDK tests, and `scripts/live-macos-smoke.mjs` pass there, including a Seatbelt-enforced network/secret block. Tune the SBPL profile further before use on hostile code.
- **cgroup attach needs Linux 5.7+.** Helpers use `clone3(CLONE_INTO_CGROUP)`. If a cgroup leaf is active on an older kernel, helper start fails instead of falling back. On systems without systemd user delegation or a writable cgroup parent, cgroup limits degrade to rlimits and timeout with a warning. `SANDBOX_ENGINE_CGROUP_ROOT` can point at a delegated directory.
- **Warm pool scope.** Workers are per sandbox, runtime, cwd, and limit tuple. They are single-use; after a run, the pool prepares a new worker asynchronously. The first run is always cold. A request that arrives before replenishment finishes gets a fresh worker (`warmHit: false`). With the default `--warm-pool-size 1`, leave a short gap between runs (about 150–350 ms depending on runtime) to hit the pool. This is not a true fork-from-one-zygote or CRIU snapshot; that is Phase 3 follow-up work.
- **Idle workers are not SIGSTOPed.** Measurements showed SIGSTOP/SIGCONT added ~0.4 ms and no benefit. Workers are already initialized and blocked in `read(2)` on stdin, so they consume no CPU. If you need explicit freezer semantics, add a pause flag in `pool.fill`/`runWarmWorker`.
- **Diff/commit scope.** Supported entries: regular files (text or base64 binary, bounded), symlinks, permission modes (`0777` bits), and directories. Overlayfs whiteouts and opaque directories are handled. Setuid, setgid, and sticky bits are stripped; ownership, groups, ACLs, xattrs, timestamps, and submodules are not preserved. FIFOs, sockets, and device nodes are ignored (not diffed or committed). Commit refuses absolute symlink targets, targets that escape the workspace, symlinked parent paths, path traversal, and non-regular sources. Host changes during a sandbox are not locked; commit can fail partway on conflicts.
- **No total disk quota without cgroup.** On Linux, the default state directory is tmpfs (`/dev/shm`). Large writes use RAM. `RLIMIT_FSIZE` caps one file at 256 MiB, and scratch has a 64 MiB tmpfs, but repeated file creation is not capped by size when cgroup memory accounting is unavailable. For big projects or untrusted heavy writes, use `--state-dir` on disk and delegate cgroups.
- **Landlock fallback is weaker.** `--allow-degraded-fs` uses tmpfs/bind masks over known credential directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.azure`, cloud config dirs, `.netrc`, `.npmrc`, `.git-credentials`, shell histories). It does **not** block arbitrary `.env` files outside the workspace, and a warning is attached to each run. Default mode fails closed if Landlock is absent. `SANDBOX_ENGINE_FORCE_DEGRADED_FS=1` simulates missing Landlock for tests; without `--allow-degraded-fs` it fails closed.
- **No overlayfs fallback on Linux.** If `mount -t overlay` fails inside the user namespace (old kernel, unusual lower filesystem), the run returns `SANDBOX_SETUP`.
- **macOS warnings are always present.** The Seatbelt warning is intentional so callers do not mistake the backend for a hard memory/CPU boundary.
- **Idle session reaper.** Each engine reaps idle sessions after `--idle-ttl` seconds (default 1800; 0 disables the reaper). Stale session directories older than 24 hours are also removed at daemon startup. `commit` and `kill` end a session immediately.
- **Unix socket default is `/tmp/sandbox-engine.sock`** with mode `0600`. On multi-user machines, pass `--listen unix:///run/user/<uid>/sandbox-engine.sock` and `socketPath` in the SDK.
- **TCP requires care.** The daemon only binds loopback. Use `--token` for TCP, especially in WSL2. The token is sent as plaintext inside the local framed JSON; loopback/WSL2 forwarding is local-only but not a substitute for mTLS on shared hosts.
- **Fallback process cap is coarse.** Without delegated cgroup v2, `RLIMIT_NPROC` counts every task of the host UID. The engine sets it to `host task count + maxProcesses × 64 + 256` so parallel sandboxes do not block each other. A fork loop can start more children before the wall-clock timeout and PID-namespace teardown stop it. Strict per-sandbox caps (`pids.max=64`) need cgroup v2.

---

## Performance measurements

Measured on this machine: Windows Node.js v26.13.1 client → `sandboxd` inside WSL2 Ubuntu 26.04.1 (kernel 6.18.58.1, x86_64) → Bash or Node runtime inside namespaces. State dir on tmpfs (`/dev/shm/sandbox-engine-1000`). The warm/cold and Node numbers below were measured before live cgroup delegation was available (rlimit/timeout fallback). `durationMs` is daemon-side time from acquire/spawn to process exit; it excludes client IPC and diff computation.

**Bash, 30 warm samples + 10 cold sandboxes (`scripts/bench-warm.mjs`):**

| Path | Min | Median | p95 | Max | Warm hits |
|------|-----|--------|-----|-----|-----------|
| Warm pool (`echo ok`) | 1.03 ms | **1.88 ms** | 3.18 ms | 4.40 ms | 30 / 30 |
| Cold (`echo cold`, new sandbox each) | 16.18 ms | **17.85 ms** | 25.07 ms | 25.07 ms | — |

Earlier runs with the same tmpfs build gave warm median 1.53–3.24 ms and cold median 6.11–13.87 ms. WSL2 scheduling and cache state move absolute numbers between runs; the warm median stayed under 5 ms in all measured runs. Putting the state directory on ext4 (`~/.cache/sandbox-engine`) raised warm median to 5.3 ms, which is why tmpfs is the Linux default.

**Node runtime (v22.14.0 Linux in WSL2, `scripts/live-node-smoke.mjs`):**

- Cold first run: 52.96 ms in the final run (~53–133 ms across runs depending on script and cache state).
- Warm runs after the first: median 8.15 ms, range 6.57–52.69 ms in the final run; 9 of 10 runs hit the pool (the first post-cold request missed while replenishment was still starting).
- Raw pre-spawned Node waiting on stdin, measured outside the engine in the same WSL2: median 13.2 ms. Node's own program compile/shutdown floor dominates its warm latency; Bash shows the engine overhead best.
- A 200-child fork loop started 200 children and was stopped by the 3 s timeout in the no-cgroup WSL2 fallback (exit 124); no `sleep` processes remained after `kill()`. With live cgroup `pids.max=64`, the loop stopped at 63 children (see below).

**Concurrency stress (`scripts/stress-100.mjs`, Bash, no cgroup):** 100 parallel sandboxes against one workspace: 100/100 succeeded with unique sandbox ids, each returning exact stdout and a single diff for its own `stress-<id>.txt`, and the host base file stayed unchanged. Final run: wall time 1.02 s; per-run latency min 16.0 ms, median 215.5 ms, p95 705.9 ms, max 737.4 ms. An earlier run under more load took 3.37 s with median 795.7 ms. After parallel `kill()`, the state directory had 0 session folders and 0 idle workers.

**Do not read these numbers as native-Linux or macOS numbers.** They were measured under WSL2. Native Linux should be equal or faster. macOS runtime smoke now passes in CI, but no warm/cold latency or stress numbers have been collected on macOS yet.

---

## Verified vs. not verified

**Verified in this session**

- `go test ./...` on Windows passes (`protocol`, `engine`, `daemon`). Linux-compiled Go test binaries for protocol, engine (including the fake-cgroup layout test), daemon, and Unix listener tests passed in WSL2 earlier. After the final `RLIMIT_NPROC` change, Linux build/vet pass and the live WSL2 suites below pass.
- Cross-builds and cross-vet pass for `linux/amd64`, `linux/arm64`, `darwin/arm64`, `darwin/amd64`, `windows/amd64`, and `windows/arm64`.
- macOS end-to-end smoke (`scripts/live-macos-smoke.mjs`) passes on GitHub Actions `macos-latest` (arm64): Bash, Python, and Node runs; piped stdio; network and host-secret blocking; wall-clock timeout; commit and rollback. CI workflow: `.github/workflows/ci.yml`.
- `sdk/typescript`: `npm run build` and `npm test` pass (including the SDK, `sb` CLI, and MCP unit/stdio tests). `npm pack --dry-run` lists `dist/cli.js`, `dist/mcp/main.js`, and both `sb` and `sandbox-mcp` bin entries.
- `sdk/python`: 10 unit tests pass on WSL2 Python 3.14.4 with a mock daemon (lifecycle, kill, error mapping, connection error, request timeout, context manager, Windows path mapping, endpoint parsing). `nimpbox-0.1.0-py3-none-any.whl` builds with `setuptools.build_meta`, installs with a temporary `pip.pyz` into a clean target, imports from that target, and runs the live filesystem smoke test.
- Live cgroup v2 enforcement (`scripts/live-cgroup-smoke.py`, WSL2, daemon auto-entered a systemd user scope and created `app.slice/sandbox-engine-1000`): no cgroup warnings; inside the sandbox `cpu.max=25000 100000`, `memory.max=67108864`, `pids.max=64`; a CPU busy loop at 0.25 core used 0.157 s CPU over 0.600 s wall; a 96 MiB allocation under a 64 MiB cap was OOM-killed (exit 137); spawning children stopped at 63 with `pids.max=64`; no cgroup leaves remained after kill.
- Native Windows launcher (`build/sandboxd-windows-amd64.exe serve`): found sibling `sandboxd-linux-amd64`, launched it in WSL2, entered a delegated cgroup, and served `sb ping` plus Bash runs on `D:\new project\scripts` and the whole `D:\new project` root (with `--timeout-ms 60000`, about 10.7 s) over `tcp://127.0.0.1:7522` from Windows.
- Windows Node runtime discovery (fresh cache, WSL had only `~/.local/bin/node` symlinked to Windows `node.exe`): the launcher skipped the Windows symlink, downloaded Node.js 22.15.0 for Linux x64 with SHA-256 verification to `~/.local/share/sandbox-engine/node`, and `sb run -r node` plus `scripts/live-node-smoke.mjs` passed from the Windows client. A cached restart found the installed node with no download message. `--wsl-node /home/yash/.local/bin/node` failed fast with a clear error.
- Landlock-degraded mode (`scripts/live-degraded-smoke.py`, `--allow-degraded-fs` plus `SANDBOX_ENGINE_FORCE_DEGRADED_FS=1`): `~/.ssh` and `~/.netrc` were masked, an arbitrary host `.env` outside the workspace was readable as expected for the weaker fallback, and the degraded warning was present. Without `--allow-degraded-fs` the same forced-unavailable run failed closed with `SANDBOX_SETUP` (`Landlock LSM is not available`).
- Extended filesystem live smoke (`scripts/live-fs-smoke.py`): modified text and binary files (`contentBase64`), mode changes (`0755`, `0600`), modified/added symlinks, empty directory add/delete, directory mode change, file/symlink/directory type replacements, opaque directory replacement (`opaque/old.txt` deleted + `opaque/new.txt` added), setuid bit stripped to `0755`, commit matched the target tree, large binary content omission, and rollback on kill all passed.
- Live CLI from Windows Node to WSL2 daemon: `sb ping` works; `sb run --json --commit` works with a WSL path (`MSYS_NO_PATHCONV=1`); default discard works; Windows drive path `D:\rea-tmp\sb-cli-win` was mapped to `/mnt/d/rea-tmp/sb-cli-win`; host output and discarded file were verified.
- Live Python SDK (`scripts/live-python-smoke.py` in WSL2, final run): cold first run 101.99 ms, warm second run 64.92 ms with `warm_hit=True`; `diff`, `commit` (host file written), `kill` discard, the API guard after commit, and context-manager cleanup pass.
- Live smoke from Windows Node to WSL2 daemon (`scripts/live-smoke.mjs`, final run):
  - overlay writes + diffs: modified `a.txt`, deleted `b.txt`, added `new.txt` and `out/d.txt`; warnings empty (cgroup limits active);
  - second run hits the warm pool (4.245 ms in the final smoke run);
  - commit writes changes to the host; `kill()` discards uncommitted changes;
  - Python: `socket()` → `EPERM`; host secret outside workspace → `EACCES`; host `/tmp` write → `EACCES`; `/proc/self/status` read allowed; `.env` inside workspace readable; UID 0 inside user namespace;
  - `mount -t tmpfs` fails (`permission denied`, exit 32); the helper is PID 1 and the runtime runs as its child;
  - 350 ms timeout kills a Python `sleep(10)` at 367.53 ms (`exitCode 124`, `timedOut: true`);
  - the process cap stops child creation at 63 (`spawn_failed_at 63 errno 11`, `pids.max=64`), then the 3 s timeout ends the run (`exitCode 124`, 3041.05 ms); no `sleep` processes remain after `kill()`;
  - `cwd: "../"` → `INVALID_REQUEST`.
- Live Node smoke (`scripts/live-node-smoke.mjs`, final run through the Windows launcher's auto-installed Linux Node.js v22.15.0): Node runs in the sandbox, writes `node-out.txt`, network is blocked `EPERM`, host secret read is blocked `EACCES`, `.env` inside workspace is readable, and commit writes `node-out.txt` to the host. Cold first run 174.51 ms; 9/10 warm hits, min 30.77 ms, median 36.45 ms, max 153.29 ms.
- 100-sandbox stress (`scripts/stress-100.mjs`, final run): 100/100 parallel Bash sandboxes succeeded with 100 unique sandbox ids, exact stdout, and one isolated diff each; host unchanged; 0 session folders and 0 idle workers left after `kill()`; final run wall 1.37 s, worker latency min 63.38 ms, median 716.32 ms, p95 1043.77 ms, max 1115.87 ms.
- Bash warm benchmark (`scripts/bench-warm.mjs`): 30/30 warm hits; warm min 1.03 ms, median 1.88 ms, p95 3.18 ms, max 4.40 ms; cold min 16.18 ms, median 17.85 ms, p95 25.07 ms, max 25.07 ms.

**Not verified / incomplete**

- **macOS runtime behavior (partially):** now executed on real macOS hardware via GitHub Actions (`.github/workflows/ci.yml`, `macos-latest` arm64). `go test ./...`, `go vet ./...`, the TypeScript and Python SDK tests, and `scripts/live-macos-smoke.mjs` pass there. The smoke covers Bash/Python/Node runs, piped stdio, network blocking, host-secret blocking, timeout, commit, and rollback. Not yet measured: warm/cold latency, the 100-sandbox stress test, cgroup-style limits (macOS has none), and `sandbox-exec` behaviour on Intel (`darwin/amd64`) hardware.
- **Native Windows kernel isolation:** Windows execution runs in WSL2 through `sandboxd.exe serve`. Native Windows process/filesystem isolation is not implemented.
- **Linux beyond WSL2/systemd:** live tests ran in WSL2 Ubuntu with systemd 259 and kernel 6.18. Non-systemd Linux hosts and kernels older than 5.7 (no `clone3(CLONE_INTO_CGROUP)`) were not live-tested; cgroup-dependent helpers need that kernel support.
- **Special file types:** FIFOs, Unix sockets, and device nodes are intentionally ignored by diff and commit; ownership, ACLs, xattrs, timestamps, and submodules are not preserved. Commit has no host-workspace lock and can fail partway on concurrent host changes.
- **Node warm-pool timing variance:** WSL2 showed 6.6–52.7 ms warm samples; a native Linux benchmark is needed for a stable Node number. Warm/cold and stress benchmarks were measured with cgroup fallback before automatic delegation and were not re-benchmarked after it.
- **Python on Windows:** path mapping and endpoint resolution are unit-tested; live Python runs used WSL2 Python 3.14.4.

---

## Roadmap (aligned with the original four phases)

| Phase | Status | Next steps |
|-------|--------|------------|
| 1. Isolated runner on primary OS | **Done for Linux via WSL2** with auto-delegated cgroup limits; Windows WSL2 launcher; **macOS now exercised on real hardware** via GitHub Actions | Native Linux test pass; microVM fallback for macOS |
| 2. CoW filesystem diff + rollback | **Done for files, modes, symlinks, directories, opaque dirs, binary extraction** | Host-workspace lock or snapshot, copy fallback when overlayfs is unavailable, special-file policy if needed |
| 3. Pre-warmed pool for sub-ms execution | **Starter pool done** (pre-started idle workers, 1.5 ms Bash median) | Shared cross-session zygote/fork server or CRIU snapshots, Node preload tuning, pool-size heuristics, cgroup-era benchmark rerun |
| 4. SDKs, CLI, benchmark suite | **Done for starter scope** (TypeScript + Python SDKs, `sb` CLI, live/benchmark scripts, 100-sandbox stress harness) | CI workflow, npm/PyPI publishing, richer examples, repeated stress/soak runs |

**Hardening backlog:** per-session idle reaper, seccomp allowlist tuning (Node/Python syscall profiles), fs-verity/hash pinning for the base layer, commit locking, and a formal escape test matrix.

---

## Development and tests

```bash
# Go tests (run on the host OS)
go test ./...
go vet ./...

# Cross builds
GOOS=linux GOARCH=amd64 go build ./...
GOOS=linux GOARCH=arm64 go build ./...
GOOS=darwin GOARCH=arm64 go build ./...
GOOS=windows GOARCH=amd64 go build ./...

# TypeScript SDK + sb CLI
cd sdk/typescript
npm install
npm run build
npm test

# Python SDK
cd sdk/python
PYTHONPATH=src python3 -m unittest discover -s tests -v
```

CI: `.github/workflows/ci.yml` runs on every push and pull request. It builds all platforms, runs Go tests and `go vet` on Linux and macOS, runs the TypeScript and Python SDK tests, and runs `scripts/live-macos-smoke.mjs` end-to-end on a GitHub-hosted macOS runner. macOS latency and stress numbers are not yet collected.

Live smoke tests (Linux/WSL2). Most expect `workspace=/tmp/sb-ws` with files `a.txt` (`base-a`), `b.txt` (`keep`), `sub/c.txt`, `.env` (`LOCAL_OK`), and a secret outside the workspace (default `/home/yash/sb-secret.env`). Override with `SB_ENDPOINT`, `SB_TOKEN`, `SB_WORKSPACE`, `SB_SECRET`. `scripts/live-fs-smoke.py` creates its own `/tmp/sb-fs` workspace. The cgroup smoke expects a normal systemd WSL2 daemon (it auto-delegates); the degraded smoke expects a daemon started with `--allow-degraded-fs` and `SANDBOX_ENGINE_FORCE_DEGRADED_FS=1` (use `--fail-closed` without `--allow-degraded-fs` to verify fail-closed).

```bash
node scripts/live-smoke.mjs
node scripts/live-node-smoke.mjs      # needs a native Linux `node` on the daemon's PATH
node scripts/bench-warm.mjs
node scripts/stress-100.mjs           # needs /tmp/sb-stress/base.txt
python3 scripts/live-python-smoke.py  # run inside WSL2; SDK is loaded from sdk/python/src
python3 scripts/live-cgroup-smoke.py
python3 scripts/live-fs-smoke.py
# Degraded FS: start sandboxd with --allow-degraded-fs and SANDBOX_ENGINE_FORCE_DEGRADED_FS=1
python3 scripts/live-degraded-smoke.py
```

The stress test expects `/tmp/sb-stress` with `base.txt` (`base`); set `SB_SANDBOXES=N` to change the count. In Git Bash, do not export a WSL-style `SB_WORKSPACE` (MSYS rewrites POSIX-looking values to Windows paths); use the script defaults or run from WSL. For `sb` CLI arguments that are WSL POSIX paths, prefix `MSYS_NO_PATHCONV=1` or pass a Windows drive path.

To try the `sb` CLI against a running daemon:

```bash
cd sdk/typescript
node dist/cli.js ping --endpoint tcp://127.0.0.1:7522 --token testtoken
MSYS_NO_PATHCONV=1 node dist/cli.js run --endpoint tcp://127.0.0.1:7522 --token testtoken --workspace /tmp/sb-ws --runtime bash "echo hi"
```

The Linux unit tests can be compiled on any host and run inside WSL2:

```bash
GOOS=linux GOARCH=amd64 go test -c -o build/linuxtests/engine.test ./internal/engine
GOOS=linux GOARCH=amd64 go test -c -o build/linuxtests/daemon.test ./internal/daemon
GOOS=linux GOARCH=amd64 go test -c -o build/linuxtests/protocol.test ./internal/protocol
# copy to WSL2, chmod +x, run
```
