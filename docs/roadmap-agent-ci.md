# Roadmap: Agent and CI integrations

Status: draft plan (January 2027)
Scope: an MCP server for coding agents, a GitHub Action, and parallel test sharding (`sb test --shards N`) so teams can run the same engine locally and in CI.
Execution plans: [five phase documents](plan/README.md) with task-level steps, interfaces, tests, and exit gates.

---

## 1. Why this matters

`sandbox-engine` already gives developers a fast local sandbox with copy-on-write files, warm runtimes, clean environments, secrets handling, and network allow lists. Two gaps block wider use:

1. **Coding agents cannot use it directly.** Agents speak the Model Context Protocol (MCP). Today they would need custom code to call the SDK.
2. **CI teams cannot adopt it in one step.** There is no packaged GitHub Action, and test suites run in one serial sandbox instead of using the engine's parallelism.

The goal is one engine that runs the same way on a developer laptop and in CI:

- An agent calls MCP tools to run code, inspect diffs, and commit changes.
- A team adds one workflow step to run its tests in sharded sandboxes.
- A developer runs the same command locally: `sb test --shards 4 -- node --test`.

### Baseline (what exists today)

| Area | Current state |
|---|---|
| Daemon protocol | Framed JSON over Unix socket or loopback TCP. Ops: `PING`, `RUN`, `RUN_STREAM`, `GET_DIFF`, `COMMIT`, `KILL`. |
| Isolation | Linux namespaces + overlayfs + Landlock + seccomp + cgroup v2; macOS Seatbelt + APFS clone; Windows through the WSL2 launcher. |
| SDKs | TypeScript (promise-based) and Python (synchronous). Both support run, stream, diff, commit, kill, volumes, secrets, network allow, and Windows/WSL path mapping. |
| CLI | `sb run` and `sb ping`. No test runner, no MCP mode, no daemon start/stop helper. |
| CI | `.github/workflows/ci.yml`: cross-builds, Go tests on Linux/macOS, TS/Python SDK tests, macOS live smoke. No Linux live smoke job and no sharded test job. |
| Packaging | Manual publish workflow for npm and PyPI. No GitHub Release binaries with checksums. |

**CI billing note:** standard GitHub-hosted runners are free for public repositories. The latest CI runs on `main` succeeded (checked 2027-01-01). If GitHub shows a billing or spending-limit error again, check the account spending limit and the runner type. Public standard runners do not use paid minutes.

---

## 2. Goals and non-goals

### Goals

- `sb test [options] -- <command>` runs a test command in a sandbox.
- `--shards N` splits test targets across N parallel sandboxes, combines results, and returns one exit code.
- Tests never write to the host workspace. Each shard uses its own copy-on-write sandbox.
- A stdio MCP server exposes the engine to coding agents with a small, safe tool set.
- A GitHub Action installs the engine, starts the daemon, runs `sb test --shards N`, writes reports, and always stops the daemon.
- The same CLI flags, environment variables, and output formats work on Linux, macOS, and Windows/WSL2.

### Non-goals for v1

- Hosted or remote execution. Everything stays local or on a CI runner.
- Distributed shards across multiple machines. `--shards N` runs inside one job.
- A full test framework. `sb test` orchestrates existing runners such as `node --test`, `pytest`, and `go test`; it does not replace them.
- MCP over HTTP/SSE, OAuth, or multi-tenant access. v1 uses stdio only.
- Windows GitHub-hosted runners in the Action. v1 targets Linux and macOS runners; Windows users run the same CLI locally through WSL2.
- Python CLI parity. The CLI remains part of the TypeScript package. The Python SDK does not need `test` or MCP support for v1.

---

## 3. Feature 1: `sb test` and parallel sharding (`--shards N`)

### 3.1 User experience

```bash
# Run the whole suite in one sandbox (default: discard changes).
sb test -w . -- node --test

# Run the same command in 4 parallel sandboxes.
sb test -w . --shards 4 -- node --test

# Choose targets explicitly and pass options to the engine.
sb test -w . -r python --shards 4 --files "tests/test_*.py" -- pytest {targets}

# Machine-readable output for CI.
sb test -w . --shards 4 --reporter json --output sb-report.json -- node --test

# JUnit output for CI test reports.
sb test -w . --shards 4 --reporter junit --output junit.xml -- node --test
```

Defaults:

- `--workspace` defaults to the current directory.
- `--runtime` defaults to `node`.
- `--shards` defaults to 1.
- Changes are always discarded. `--commit` is rejected when `--shards` is greater than 1. A single-shard run may support `--commit` later, but v1 keeps tests read-only.
- The command is passed as an argument list, not a shell string. `--shell` can opt into shell quoting if needed.

### 3.2 How sharding works

1. **Validate inputs.** Check workspace, shard count (`1..64`), target patterns, command, and engine limits before any sandbox starts.
2. **Discover targets.** Targets are test files for Node/Python and packages for Go.
   - Explicit: repeatable `--files GLOB` (or `--targets GLOB`). Paths are relative to `--workspace`.
   - Built-in presets:
     - Node: `**/*.test.{js,mjs,cjs}` and `**/test/**/*.{js,mjs,cjs}` (deduplicated, excluding `node_modules`).
     - Python: `**/test_*.py` and `**/*_test.py`.
     - Go (phase 2): packages from `go list ./...`.
   - If no targets match, exit with a clear error. Do not silently run zero tests.
3. **Order and split.** Sort targets by path with a stable byte order. Shard `i` gets targets at indexes `i, i+N, i+2N, ...` (round robin). The plan is deterministic across machines.
4. **Run shards in parallel.** One sandbox per non-empty shard, created lazily by the SDK. All shards get the same workspace, `cwd`, runtime, limits, env, volumes, secrets, and network allow list.
5. **Pass shard data to the command.**
   - Replace `{targets}` in command arguments with the shard target list, shell-quoted if `--shell` is set.
   - If no `{targets}` placeholder exists, append the shard targets as final arguments. Use `--no-targets` to skip appending and read env only.
   - Set env vars inside the sandbox:
     - `SB_SHARD_INDEX` (0-based)
     - `SB_SHARD_TOTAL`
     - `SB_TEST_TARGETS` (newline-separated target list)
6. **Collect results.** Keep stdout, stderr, exit code, duration, timeout flag, warnings, and file diffs per shard. Print prefixed logs in text mode. Return exit code 0 only when every shard exits 0. Use exit code 1 for test failures and 2 for CLI/daemon errors.
7. **Always clean up.** Kill every created sandbox in `finally`. Forward `SIGINT`/`SIGTERM` to cancel active runs and kill all sandboxes. Never leave workers behind on failure, timeout, or Ctrl+C.

Edge cases:

- `N` larger than the target count: extra shards are marked skipped and do not start a sandbox.
- One shard: skip the parallel path and run the normal single sandbox path.
- A shard command times out: mark that shard failed, kill it, keep or stop other shards based on `--fail-fast`.
- Discovery finds duplicates: deduplicate before sorting.
- Workspace paths on Windows: use the existing SDK path mapping and add tests for shard targets.

### 3.3 Reporters

| Reporter | Behavior |
|---|---|
| `text` (default) | Human summary per shard and a final summary with pass/fail counts, duration, and failed shard indexes. |
| `json` | Full machine-readable result: shard plan, per-shard results, exit codes, durations, warnings, and target lists. Stable schema with a version field. |
| `junit` | JUnit XML for CI. Phase 1: one testcase per target when the command reports per-target status, otherwise one testcase per shard. Phase 2: adapters for Node's JUnit reporter and pytest's `--junitxml` output. |

`--output FILE` writes the report to a file. Without it, the report goes to stdout, except text mode which prints to stdout and warnings to stderr.

### 3.4 SDK and CLI structure

- Extract test-plan, shard, and reporter logic into TypeScript modules under `sdk/typescript/src/` so the MCP server and Action can reuse them later.
- Refactor `cli.ts` into a small subcommand router before adding `sb test` and `sb mcp`. Keep existing `sb run` and `sb ping` behavior unchanged.
- No daemon protocol change is required for v1. Each shard is a normal session using `RUN`, `GET_DIFF`, and `KILL`.
- Later (not v1): a daemon-side `RUN` batch or session reattach would reduce connection overhead, but the SDK can start N sandboxes now.

### 3.5 Limits and safety

- `--shards` accepts `1..64`. Each shard gets its own memory, CPU, process, and timeout caps. Total resource use is `N` times the per-sandbox limits. Document this in help and README.
- Default limits stay the same (512 MiB, 1.0 CPU, 64 processes). CI users can lower limits per shard.
- Network is denied by default. Forward `--network-allow`, `--secrets`, `--volume`, and `--env` to every shard.
- Warn when shards share a volume, because parallel writes to the same host directory can race. Read-only volumes are safe.
- Tests run with the clean sandbox environment. Host env values are passed only through explicit `--env` flags.

### 3.6 Tests and acceptance criteria

Unit tests (mock daemon):

- Target discovery, deduplication, stable sorting, and round-robin split.
- Shard count edge cases: 0, 1, more shards than targets, 64 shards.
- `{targets}` replacement, append mode, `--no-targets`, shell quoting.
- Exit code aggregation, `--fail-fast`, timeouts, cleanup after errors and signals.
- JSON schema snapshot and JUnit XML validity.
- Help text and flag validation.

Live tests (Linux/WSL2, macOS, Windows launcher):

- Run `examples/task-cli` with 4 shards; all pass and host stays unchanged.
- Add a temporary failing test; verify nonzero exit, failed shard reported, and no leftover sessions.
- Verify warm pool works across parallel shards.
- Verify `--reporter junit` and `--reporter json` outputs parse.
- Run the mini project through the Windows launcher with sharding.

Done when:

- The same command and results work locally and in the GitHub Action.
- A sharded run of independent test files finishes in parallel without host writes.
- Cancellation, failure, and timeout leave zero sandboxes and zero worker processes behind.

---

## 4. Feature 2: MCP server for coding agents

### 4.1 User experience

The npm package ships a `sandbox-mcp` binary and `sb mcp` subcommand. Both run a Model Context Protocol server over stdio.

Example client config (Claude Desktop, Cursor, VS Code, and similar):

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@1", "mcp", "--root", "/path/to/projects"],
      "env": {
        "SANDBOX_ENGINE_ENDPOINT": "unix:///tmp/sandbox-engine.sock"
      }
    }
  }
}
```

Usage rules:

- stdout carries only MCP JSON-RPC frames. All logs go to stderr.
- The server is local-only. It connects to a local daemon through the existing endpoint resolution (Unix socket, loopback TCP, or Windows/WSL2).
- The server keeps a map of sandbox IDs it created and tracks workspace roots and policies.

### 4.2 Tools

| Tool | Purpose | Inputs | Outputs | Notes |
|---|---|---|---|---|
| `sandbox_run` | Run code or a command in the workspace sandbox | `workspace` (or default root), optional `sandboxId`, `runtime`, `code` or `command` (+ optional `shell`), `cwd`, `timeoutMs`, `env`, `networkAllow`, `volumes`, `includeDiffContent` | `sandboxId`, `stdout`, `stderr`, `exitCode`, `durationMs`, `timedOut`, `truncated`, `resultTruncated`, `warmHit`, `warnings`, `fileDiffs` | Streams throttled progress notifications for long runs. New sandbox when `sandboxId` is omitted. Supports MCP cancellation. Serialized per sandbox. |
| `sandbox_diff` | Show pending changes | `sandboxId` | `files[]` | Same data as `GET_DIFF`. |
| `sandbox_commit` | Apply changes to the host workspace | `sandboxId` | `files[]` | Marked destructive. Allowed only under configured roots and not in read-only mode. Host conflict returns `CONFLICT`. |
| `sandbox_kill` | Discard sandbox and writes | `sandboxId` | `killed` | Idempotent. |
| `sandbox_list` | List sandboxes owned by this server | none | `[]` of `{sandboxId, workspace, runtime, createdAt}` | Server-side map; no daemon protocol change. |
| `sandbox_ping` | Check daemon status | none | version, platform, protocol, capabilities | Use to diagnose setup. |

Startup flags and policy:

- `--root DIR` (repeatable): allowed workspace roots. Default: current directory. Resolve symlinks with `realpath`; reject workspace and volume paths outside allowed roots.
- `--read-only`: reject `sandbox_commit` and writable volume requests.
- `--allow-network`: allow `networkAllow` requests. Without it, network is always denied.
- `--allow-volume`: allow `volumes` requests, still limited to `--root` paths. Default off.
- `--auto-start`: if the endpoint is the default local endpoint and `PING` fails, start `sandboxd` as a child process and stop it on exit. Do not auto-start when an explicit remote TCP endpoint is set.
- Token comes from `SANDBOX_ENGINE_TOKEN` or `--token`. Never print it.
- Secrets are passed by name only. The MCP server never reads or returns secret values.

### 4.3 Protocol and implementation

- Use the official MCP TypeScript SDK if its current version supports the needed tools API and works with Node 20+. Pin the version. If the dependency is too heavy, write a small stdio JSON-RPC 2.0 handler and test it against the official MCP test client.
- Support `initialize`, `notifications/initialized`, `ping`, `tools/list`, and `tools/call`. Return standard MCP errors for unknown tools, bad arguments, and policy denials.
- Advertise tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) so clients can ask for confirmation on commit.
- Map daemon errors to MCP tool errors with the same stable codes (`INVALID_REQUEST`, `WORKSPACE_NOT_FOUND`, `CONFLICT`, `UNAUTHORIZED`, and others).
- Stream `sandbox_run` output with MCP progress notifications while using `runStream` internally. Send a final tool result with accumulated output and diffs.
- Shut down cleanly: kill all sandboxes owned by the server on `SIGINT`, `SIGTERM`, stdin close, and uncaught errors. Stop the daemon only if the server started it.

### 4.4 Security review items

- Path traversal through `workspace`, `cwd`, or volume paths: normalize, resolve symlinks, and enforce `--root`.
- Host env leakage: the daemon already builds a clean env; the MCP server forwards only explicit values.
- Prompt-driven misuse: commit needs an existing sandbox ID owned by this server. Never accept raw host paths for commit.
- Output size: daemon caps stdout/stderr and diff content; keep MCP responses bounded and truncate long tool output with a clear flag.
- Token and stderr logs: redact tokens; never log request payloads that include env values or secrets.
- Windows path mapping: accept drive and UNC paths through the SDK; test volume restrictions with mapped paths.

### 4.5 Tests and acceptance criteria

- Stdio integration tests with a mock daemon and with the real daemon: initialize, list tools, run, diff, commit, kill, ping, list.
- Schema snapshot test for tool definitions, including annotations.
- Policy tests: workspace outside root, symlink escape, volume without flag, network without flag, commit in read-only mode.
- Cleanup test: disconnect client, verify all sandboxes are killed.
- Auto-start test: no daemon, server starts one, tool works, server stops it on exit.
- Config examples for Claude Desktop, Cursor, and VS Code in docs.
- Done when a coding agent can run code, inspect diffs, commit, and clean up through MCP with no custom glue code and no stdout noise.

---

## 5. Feature 3: GitHub Action

### 5.1 User experience

At the repository root, `action.yml` defines a composite action:

```yaml
name: Test in sandbox
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - uses: Migratedboy/Velo-sandbox@v1
        with:
          command: node --test
          shards: 4
          report: junit
          report-path: junit.xml
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: sandbox-test-report
          path: junit.xml
```

The action owns the daemon lifecycle. Users do not write shell steps to start or stop it.

### 5.2 Inputs, outputs, and steps

Inputs:

| Input | Default | Meaning |
|---|---|---|
| `version` | `latest` | npm package and daemon release version. Pin major (`1`) or exact version in real workflows. |
| `command` | `node --test` | Test command passed to `sb test`. |
| `runtime` | `node` | Runtime name. |
| `workspace` | `.` | Workspace path. |
| `shards` | `1` | Parallel shard count. |
| `cwd` | `.` | Working directory inside the workspace. |
| `files` | empty | Newline-separated target globs. Empty uses runtime preset. |
| `timeout-ms` | `30000` | Per-shard timeout. |
| `memory-mib` | daemon default | Per-shard memory cap. |
| `cpu` | daemon default | Per-shard CPU cap. |
| `network-allow` | empty | Newline-separated allowed targets. |
| `secrets` | empty | Newline-separated secret names. Values come from environment variables with the same name at workflow level. |
| `env` | empty | Newline-separated `KEY=VALUE` pairs passed to the sandbox. |
| `report` | `junit` | Reporter: `junit`, `json`, or `text`. |
| `report-path` | `sandbox-report.xml` | Report file path on the runner. |
| `allow-degraded-fs` | `false` | Pass through to daemon only when a runner cannot use Landlock. |
| `upload-artifact` | `true` | Upload the report as a workflow artifact. |

Outputs: `result` (`passed` or `failed`), `report-path`, and `daemon-log` (path to captured daemon log).

Steps inside the composite action:

1. Detect OS and architecture. v1 supports Linux x64/arm64 and macOS x64/arm64.
2. Install `sandbox-engine` CLI from npm at the requested version (or use `use-local: true` for this repository's own CI and action development).
3. Download the matching `sandboxd` binary from GitHub Releases. Verify SHA-256 against the release checksums file. Fall back to a clear error that names the missing asset.
4. Create a temporary directory with mode `0700`. Generate a random per-job token. Write a secrets JSON file (mode `0600`) only when `secrets` is set, reading values from runner env. Never echo values.
5. Start the daemon in the background on a free loopback TCP port (or `tcp://127.0.0.1:7522` if free). Send logs to a temp file. Wait for `PING` with a bounded retry loop (for example 30 seconds). On startup failure, print the daemon log and fail fast.
6. Run `sb test` with endpoint and token env vars, `--shards`, reporter settings, and all forwarded flags. Capture the exit code without stopping the script.
7. In an `always()` step, kill the daemon and delete temp secret files. Remove the pid file.
8. In an `always()` step, upload the report artifact when enabled and write a short summary to `$GITHUB_STEP_SUMMARY` (passed/failed shards, duration, failed targets).
9. Return the test exit code. A test failure fails the job. A setup failure fails with a different, clear message.

### 5.3 Runner support and constraints

- **Linux runners:** require user namespaces, overlayfs mounts in a user namespace, and writable `/tmp` or `/dev/shm`. Validate on `ubuntu-latest` in a day-one spike. If any feature is missing, fail with a message that lists the required kernel features and points to `allow-degraded-fs` only as a weaker fallback.
- **macOS runners:** use the existing Seatbelt + APFS clone backend (already covered by the repository's macOS smoke job).
- **Windows runners:** not supported by v1. Document the local Windows/WSL2 path separately.
- Hosted runners are fresh VMs, so workspace snapshot cost is mostly one overlay lowerdir per shard. Each shard's writes go to tmpfs upperdirs.
- The action must not require repository secrets for normal test runs. Fork pull requests then work without secret access.

### 5.4 Release and supply-chain prerequisites

- Add a release workflow triggered by version tags:
  - Build `sandboxd` for linux amd64/arm64, darwin amd64/arm64, windows amd64, plus `sandboxd-linux-<arch>` naming used by the WSL launcher.
  - Generate `SHA256SUMS`.
  - Attach binaries and checksums to the GitHub Release.
  - Publish npm and PyPI packages from the same tag (fold the existing manual `publish.yml` into this flow or call it after checks pass).
- Version alignment: `sandboxd --version`, `PING.version`, and npm package version must match for v1. The CLI checks `PING.protocol` and warns on mismatch.
- Pin all third-party actions in this repository's workflows by commit SHA where practical. The composite action itself uses `actions/upload-artifact@v4` and `actions/github-script` only if needed.
- Tags: publish immutable `v1.0.0` and a moving `v1` tag. Document how to pin by SHA.

### 5.5 Dogfood and CI changes in this repository

- Add a CI job that uses `./` (local action mode) on `ubuntu-latest` and `macos-latest` to run `examples/task-cli` with `shards: 2` or the repository's own test suites where applicable.
- Add a Linux live job that runs the mini project, proxy smoke, and sharded test smoke under the Action. Today the repository only runs live smoke on macOS.
- Keep existing Go, TS, Python, cross-build, and macOS smoke jobs. Sharding applies only to test suites that benefit; do not slow down small unit suites.
- Add `actionlint` and shell lint checks for `action.yml` and workflow files.

### 5.6 Tests and acceptance criteria

- Local action test with a public test repo or a temporary repo in CI.
- Passing suite: exit 0, report uploaded, summary shows all shards passed, daemon stopped.
- Failing suite: exit 1, report lists failed shard, daemon stopped, no temp files with secrets remain.
- Cancelled job or failed `sb` start: cleanup step still stops the daemon.
- Missing asset, bad checksum, unsupported OS, and daemon startup failure each give a clear error.
- Fork PR workflow with no secrets succeeds.
- Done when a new public repository adds the workflow snippet and gets sharded sandbox tests with no other setup.

---

## 6. Shared foundations

### 6.1 CLI and daemon lifecycle helper

- Split `cli.ts` into `cli/` modules for option parsing, `run`, `ping`, `test`, `mcp`, and shared report types.
- Add a small helper to find and start `sandboxd`:
  - `sb doctor`: check endpoint, ping, protocol version, runtime availability, and isolation features.
  - Optional `sb daemon start|stop|status` or keep start/stop internal to MCP and Action. Decision: keep v1 scope smaller and expose `sb doctor`; Action owns daemon start/stop with the plain binary.
- `sb doctor` output includes: daemon version, platform, protocol, capabilities, workspace writability, warm hit sample, and isolation warnings.

### 6.2 Protocol

No breaking change is required for v1. Possible additive changes later:

- `CANCEL` or request cancellation support for long MCP runs. v1 cancels by killing the sandbox.
- `LIST_SESSIONS` for reattach across MCP restarts. v1 tracks sessions in the MCP server process.
- Batch run helper. v1 starts parallel SDK sessions.

If any op is added, bump `Protocol` only for breaking changes and update `PING.capabilities` and both SDKs.

### 6.3 Packaging

- npm package adds `sandbox-mcp` bin and keeps `sb`.
- Python SDK stays unchanged except docs that point to the CLI/Action.
- Release assets include the Windows launcher and Linux WSL binary pair.
- Docs: update root README, TS README, add `docs/mcp.md`, `docs/testing.md`, and `docs/github-action.md`.

---

## 7. Phases and schedule

Detailed execution plans live in [docs/plan/](plan/README.md). Estimates assume one developer. Each phase ends with a working, tested increment.

| Phase | Duration | Deliverables | Exit gate |
|---|---|---|---|
| [**Phase 1. `sb test` and parallel sharding**](plan/phase-1-test-sharding.md) | 8–10 days | CLI test runner; Node/Python presets and `--files`; runtime command wrappers; deterministic round-robin sharding; parallel sandboxes; `SB_SHARD_*` env vars; text/JSON/JUnit reports; timeouts; signal cleanup. No daemon protocol change. | `sb test --shards 4` passes, fails, times out, and cancels cleanly with no host writes or leftover sandboxes; Windows launcher works. |
| [**Phase 2. MCP server**](plan/phase-2-mcp-server.md) | 6–7 days | Stdio server (`sandbox-mcp` / `sb mcp`); six tools (`sandbox_run`, `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, `sandbox_list`, `sandbox_ping`); `command` mode; cancellation; per-sandbox queue; workspace root policy; read-only/network/volume flags; runtime discovery (`PING.runtimes`); result/progress bounds; auto-start; cleanup; client configs. | All six tools work through stdio on the real daemon; cancellation, concurrency, policy denials, auto-start race, and shutdown cleanup pass tests. |
| [**Phase 3. GitHub Action**](plan/phase-3-github-action.md) | 5–7 days | Composite `action.yml`; release binary download with checksum verification; per-job token; secrets file; daemon start/wait/stop; sharded test run; artifact upload; job summary; fork PR safety. Linux and macOS runners for v1. | A fresh public repo runs sharded tests through the Action; pass, fail, setup error, and cleanup paths pass. |
| [**Phase 4. Shared work**](plan/phase-4-shared-work.md) | 5–6 days across phases | CLI refactor; `sb doctor`; release workflow with checksums; docs; CI dogfooding. | Existing CLI behavior preserved; dry-run release assets + `SHA256SUMS` verified; docs valid; new CI jobs green. |
| [**Phase 5. Hardening and v1 release**](plan/phase-5-hardening-release.md) | 4–6 days | Cross-platform matrix; security review; stress and cleanup tests; performance measurements; version alignment; docs final pass; `v1.0.0` release and post-release smoke. | Full matrix passes; no high-severity findings; public release assets, npm, PyPI, Action, and MCP client smoke pass. |

Total: about 5–7 weeks of focused work. Phase 4 CLI refactor and release workflow start early because Phase 1 and Phase 3 depend on them. See [the phase index](plan/README.md) for the exact ordering.

---

## 8. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| GitHub-hosted Linux runners lack required kernel features or user namespaces | Action cannot run | Test in M0 before building the Action. Document requirements. Keep fail-closed default; offer degraded mode only as an explicit weak fallback. |
| macOS GitHub runners block `sandbox-exec` or clone behavior differs | CI job fails | Existing macOS smoke job already validates the backend; add Action job early. |
| Each shard starts a cold sandbox and adds overhead | Small suites get slower | Keep default `--shards 1`; use the warm pool; document when sharding helps; measure with `bench-warm.mjs`. |
| Parallel tests share host volumes or external services | Flaky failures or races | Warn on shared volumes; default no network; document isolated shard env vars. |
| MCP stdout gets polluted by logs or warnings | Clients disconnect | Strict stdout-only protocol output; all logs to stderr; stdio integration tests in CI. |
| MCP clients differ in protocol versions and tool annotations | Broken integration | Use the official MCP SDK and pinned protocol version; test with at least two real clients before v1. |
| Agent commits unsafe changes or escapes workspace root | Data loss or host compromise | `--root` enforcement with symlink resolution; read-only mode; destructive annotation; commit only for server-owned sandbox IDs. |
| Secrets leak in logs, reports, or summaries | Credential exposure | Pass secret names only; daemon redacts values; temp secrets file mode `0600`, always deleted; never print env or payload values. |
| Action supply-chain risk from downloaded binaries | Tampered executor | Release assets with SHA-256 checksums verified by the action; pin action version tags/SHAs; minimal `contents: read` permission. |
| Command injection through test command or target paths | Arbitrary host command execution | Pass argv arrays to the daemon; no host shell invocation; optional `--shell` only inside sandbox; shell-quote targets inside the sandbox. |
| Release asset and package version skew | Action starts wrong daemon | Single version input; check `PING.version` and protocol; fail on mismatch. |
| Windows path differences in shard targets, roots, volumes | Features fail on Windows | Reuse SDK path mapping; add Windows launcher live tests for sharding and MCP root checks. |

---

## 9. Later work (after v1)

- Duration-aware sharding using previous shard timings (`--timings-file`).
- Distributed matrix sharding: `--shard-index I --shard-total N` so CI matrix jobs can split one suite across runners.
- Retry and flaky-test detection (`--retries`, quarantine reports).
- Native JUnit parsing for more runners (Go `-json`, Rust, Java, Ruby) and test-level annotations in GitHub checks.
- `sandbox_test` MCP tool that reuses the sharded test runner.
- MCP resources and prompts (workspace docs, test plans), HTTP/SSE transport with local auth, and multi-session reattach.
- Daemon `CANCEL` op and `LIST_SESSIONS` for long-running MCP servers and reconnects.
- Action Windows/WSL support and Docker-container runner mode.
- `sb doctor --fix` and automatic Linux Node installation for local CLI users.

---

## 10. Decisions to confirm before coding

Recommended defaults are listed; change them only if needed.

1. **MCP dependency:** use the official MCP TypeScript SDK (recommended) and keep it pinned, instead of hand-writing JSON-RPC.
2. **Action type:** composite action (recommended) rather than a compiled JavaScript action. It is easier to audit and keeps shell logic in one file.
3. **Test targets in v1:** Node and Python presets plus explicit `--files`. Go/Rust/Java get presets after v1, but explicit commands and `SB_TEST_TARGETS` work for them immediately.
4. **MCP commit policy:** commit allowed only for sandboxes created by this server and only under `--root`; `--read-only` disables it (recommended).
5. **Action platforms in v1:** Linux and macOS runners (recommended); Windows stays local through WSL2.
6. **Version pinning:** one `version` input controls both npm CLI and daemon binary; releases publish matching artifacts and checksums (recommended).

---

## 11. Definition of done for the whole program

- A developer can run `sb test --shards 4` locally on Linux, macOS, or Windows/WSL2 and get the same results and exit code as serial runs.
- A coding agent can connect through MCP, run code in a sandbox, review the diff, commit, and clean up with workspace-root protection.
- A team can add one GitHub Action step plus a test command and run sharded tests in CI with JUnit/JSON reports, a job summary, and guaranteed daemon cleanup.
- Existing CI, unit tests, SDK tests, live smoke tests, proxy smoke tests, and the Windows launcher mini project still pass.
- Docs contain copy-paste examples for local CLI, MCP clients (Claude Desktop/Cursor/VS Code), and GitHub Actions, plus a security and runner-requirements page.
