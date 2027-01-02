# Phase 1 — `sb test` and parallel sharding

| Field | Value |
|---|---|
| Duration | 8–10 working days |
| Depends on | Existing single-file CLI in `sdk/typescript/src/cli.ts` (Phase 4 refactor not required; add `sb test` like `sb mcp`); Phase 2 MCP is complete and already consumes `src/testing/wrappers.ts` |
| Unlocks | Phase 3 (Action runs `sb test`), docs and CI dogfooding |
| Deliverable | Working `sb test --shards N` on Linux, macOS, and Windows/WSL2 |

---

## 1. Goal

Add a test runner subcommand to the `sb` CLI. It runs an existing test command inside the sandbox, splits test targets across parallel sandboxes with `--shards N`, passes shard metadata through `SB_SHARD_*` environment variables, prints or writes text/JSON/JUnit reports, enforces timeouts, and always cleans up.

No daemon protocol change is needed. Each shard uses the existing TypeScript SDK and creates its own sandbox session.

Runtime command wrappers already exist in `src/testing/wrappers.ts` and are used by the completed MCP server command mode. Phase 1 reuses them and must not break their exported API (`buildCommandProgram(runtime, argv)`, `parseShellWords`, `normalizeRuntimeName`).

Out of scope for this phase:

- GitHub Action (Phase 3). The MCP server (Phase 2) is complete and already uses the wrapper generator; keep its exports stable.
- Remote or multi-machine shards.
- Per-test parsing for every test framework. JUnit v1 reports one testcase per shard (see section 7).
- Committing changes from a test run. Tests never modify the host workspace.

---

## 2. Deliverables

- [ ] `sb test [options] [--] <command...>` works; `--shards N` runs N parallel sandboxes.
- [ ] `sb test` is wired into `cli.ts` dispatch and help (Phase 4 refactor optional).
- [ ] Node and Python target presets plus repeatable `--files GLOB`; duplicate and out-of-workspace paths rejected.
- [ ] Deterministic round-robin shard plan (sorted targets, shard `i` gets indexes `i, i+N, ...`).
- [ ] `SB_SHARD_INDEX`, `SB_SHARD_TOTAL`, and `SB_TEST_TARGETS` set in every shard; user values for these names rejected.
- [ ] `{targets}` placeholder, append mode, `--no-targets`, and `--shell` work with safe quoting.
- [ ] Runtime command wrappers for Node, Python, Bash, Ruby, PHP, Go, Rust, and Java.
- [ ] Text, JSON, and JUnit reporters; `--output FILE`; `--summary-json FILE`.
- [ ] Per-shard timeout and process cleanup; Ctrl+C and SIGTERM kill every sandbox and leave no workers behind.
- [ ] `--max-parallel N` (cap concurrent shards separately from `--shards`), `--dry-run` (print plan only), and `--plan-json FILE` (export shard plan for external orchestrators).
- [ ] `--retry N` and `--only-failed FILE` for re-running failed or flaky shards from a prior report.
- [ ] Optional auto-compute of `--shards` from available CPU and memory when the flag is omitted.
- [ ] `runTestSuite` stays free of CLI side effects (`process.exit`, global signal handlers, console output) so it can back a future MCP `sandbox_test` tool.
- [ ] Reuse the completed MCP policy module for `--files`, `--volume`, and `--workspace` validation where practical.
- [ ] Define a per-test reporter adapter interface now (v1 stays shard-level).
- [ ] Unit tests, mock-daemon CLI tests, live Linux/WSL2 and Windows-launcher tests, and docs.

---

## 3. Starting point

Existing pieces to reuse:

- `sdk/typescript/src/sandbox.ts`: `Sandbox` with `run`, `runStream`, `diff`, `commit`, `kill`; Windows/WSL path mapping.
- `sdk/typescript/src/client.ts`: endpoint parsing, framed JSON requests.
- `sdk/typescript/src/cli.ts`: single-file CLI (`sb run`, `sb ping`, `sb mcp`). Add `sb test` dispatch and help here (Phase 4 refactor optional).
- `sdk/typescript/src/testing/wrappers.ts`: already implemented for MCP command mode. Reuse; do not change its exported signatures incompatibly. Add shell-line helpers only if needed.
- `sdk/typescript/src/mcp/policy.ts`: completed in Phase 2. Reuse its root canonicalization and path checks for `--files`, `--volume`, and `--workspace` validation where practical (optional bridge).
- `internal/engine/runtime.go`: runtimes accept **code on stdin**, not command arguments:
  - `node -`, `python3 -`, `bash --noprofile --norc -s`, `ruby -`, `php`
  - `go`, `rust`, `java` are file-based: source on stdin, compiled and run through `/bin/sh -c`.
- `examples/task-cli`: 7 Node tests (`node --test`), already used by the mini project live test.
- Engine limits: timeout 10–120000 ms, memory 32–8192 MiB, CPU 0.1–8.0 cores, code up to 1 MiB.

Because the daemon takes code, `sb test` must generate a small wrapper program in the selected runtime. The wrapper runs the requested command with arguments inside the sandbox, inherits stdio, and returns the child exit code.

---

## 4. CLI contract

### 4.1 Usage

```text
sb test [options] [--] <command...>

Examples:
  sb test -w examples/task-cli -- node --test
  sb test -w . --shards 4 -- node --test
  sb test -w . --files "tests/test_*.py" -- pytest {targets}
  sb test -w . --shards 4 --reporter json --output sb-report.json -- node --test
  sb test -w . --shards 4 --reporter junit --output junit.xml -- node --test
```

Rules:

- Options are parsed until `--` or the first non-option argument. Everything after `--` is the command and is never parsed as an `sb test` option.
- Without `--`, the first argument that does not start with `-` starts the command. Use `--` when the command has its own flags (for example `-- node --test`).
- The command must not be empty. Missing command is a CLI error (exit 2).
- Command arguments are passed as an argv array. No host shell is involved. `--shell` opts into `/bin/sh -c` inside the sandbox only.
- `--commit` is not a valid `sb test` option. Tests always discard changes. If a user passes it, fail with `unknown option: --commit` and a hint that tests never commit.
- `--dry-run` validates and discovers targets, prints the shard plan (targets per shard), and exits 0 without creating a sandbox.

### 4.2 Options

| Option | Default | Meaning |
|---|---|---|
| `-w, --workspace DIR` | current directory | Host workspace. Translated on Windows by the SDK. |
| `-r, --runtime NAME` | `node` | Runtime for wrapper execution. All built-in runtimes supported. |
| `--cwd DIR` | `.` | Working directory inside the workspace. |
| `--shards N` | auto (see note) | Parallel shard count, integer 1–64. If omitted, compute from available CPU and memory (optional enhancement; default 1 if detection fails). |
| `--max-parallel N` | `--shards` value | Cap concurrent shard runs separately from the shard count. Useful on small machines. |
| `--dry-run` | off | Print the shard plan (targets per shard) and exit without running. |
| `--plan-json FILE` | none | Write the shard plan as JSON for external orchestrators (e.g. Phase 3 Action). |
| `--retry N` | `0` | Re-run failed shards up to N times (for flaky tests). |
| `--only-failed FILE` | none | Run only the shards marked failed in a prior report JSON. |
| `--files GLOB` | preset | Repeatable target glob relative to the workspace. Replaces the runtime preset. |
| `--no-targets` | off | Do not replace `{targets}` or append targets to the command. Still sets env vars. |
| `--shell` | off | Run command through `/bin/sh -c` inside the sandbox with shell-quoted args and targets. |
| `--fail-fast` | off | On first failed shard, kill running shards and mark them cancelled. |
| `--timeout-ms N` | `30000` | Per-shard timeout, 10–120000. |
| `--memory-mib N` | daemon default | Per-shard memory cap. |
| `--cpu N` | daemon default | Per-shard CPU cap. |
| `--env KEY=VALUE` | none | Repeatable extra env var passed to every shard. |
| `--volume HOST:SANDBOX[:ro]` | none | Repeatable volume mount; `:ro` makes it read-only. |
| `--secret NAME` | none | Repeatable secret name injected into every shard. |
| `--network-allow HOST[:PORT]` | none | Repeatable allow-list entry. Empty means deny all. |
| `--reporter text\|json\|junit` | `text` | Report format. |
| `--output FILE` | stdout | Write the report to a file (atomic replace). |
| `--summary-json FILE` | none | Also write the JSON report to this file, with any reporter. |
| `-q, --quiet` | off | Hide summary and warning lines on stderr (text mode keeps runtime output). |
| `--endpoint URL`, `--socket PATH`, `--token TOKEN` | env/default | Same as `sb run`. |
| `-h, --help` | | Show help. |

### 4.3 Exit codes

| Code | Meaning |
|---|---|
| `0` | All shards exited 0 (or no target was run because `--no-targets` was passed). |
| `1` | At least one shard failed its command or timed out. |
| `2` | CLI validation, daemon, setup, or reporter write error. |
| `130` / `143` | Cancelled by SIGINT / SIGTERM after cleanup. |

### 4.4 Option validation rules

- `--shards`: integer, 1–64, safe integer. Reject `0`, negatives, decimals, text.
- `--files`: must not be empty; must not be absolute; must not contain `..` that escapes the workspace after normalization.
- `--env`: split on the first `=`. Key must match POSIX env name rules. Reserved names `SB_SHARD_INDEX`, `SB_SHARD_TOTAL`, `SB_TEST_TARGETS` are rejected with a clear message. Duplicate keys: last value wins (same as SDK env merge).
- `--volume`: parse the optional `:ro` / `:rw` suffix first, then split host and sandbox path at the last `:` before the relative sandbox path. Host path must exist and be a directory. `sandboxPath` must be relative and must not escape.
- `--secret`: valid env name, at most 32 entries.
- `--output` / `--summary-json`: parent directory must exist; write temp file in the same directory and rename.
- Reporter must be one of `text`, `json`, `junit`.
- Validate everything before starting any sandbox.

---

## 5. Target discovery

### 5.1 Model

```ts
export interface TestTarget {
  /** POSIX-style path relative to the workspace, e.g. "test/store.test.js". */
  path: string;
}
```

Targets are files for Node and Python. (Go packages are a later enhancement; `--no-targets` and `SB_TEST_TARGETS` with a custom command still work.)

### 5.2 Presets

| Runtime | Patterns | Default excludes |
|---|---|---|
| `node` (and aliases `nodejs`, `node20`, `node22`, `node24`) | `**/*.test.{js,mjs,cjs}`, `**/*.spec.{js,mjs,cjs}` | `node_modules`, `.git`, `dist`, `build`, `coverage` |
| `python` (and `python3`, `python312`, `python313`, `python314`) | `**/test_*.py`, `**/*_test.py` | `.git`, `.venv`, `venv`, `__pycache__`, `.tox`, `node_modules` |

- Presets use the workspace root, not `--cwd`.
- Other runtimes have no preset. Require `--files` or pass `--no-targets` with a whole-suite command.
- `--files` replaces the preset entirely when provided (repeatable patterns are OR-ed).

### 5.3 Glob support

Implement a small zero-dependency recursive walker plus glob matcher in `src/testing/discover.ts` (Node 20 compatible; do not rely on `fs.globSync`, which needs a newer Node).

Supported syntax:

- `*` matches characters except `/`
- `**` matches zero or more directories
- `?` matches one character except `/`
- `{a,b}` matches alternatives without nesting
- Literal paths without wildcards match exact relative files

Unsupported syntax (`[]` classes, extglobs, brace ranges) is treated as literal text. Document this subset in help and `docs/testing.md`.

### 5.4 Discovery algorithm

1. Resolve workspace to an absolute host path. Confirm it is a directory.
2. Normalize every `--files` pattern to POSIX slashes. Reject absolute paths and patterns containing `..` segments.
3. Walk the workspace once, skipping excluded directory names and symlinked directories (do not follow symlinks to avoid loops or escaping the workspace).
4. Match each relative file path against patterns. Collect matches as a set (deduplicate).
5. Sort paths with a stable byte-order comparison (`a < b ? -1 : a > b ? 1 : 0`, not locale compare).
6. If the list is empty: return error code `NO_TEST_TARGETS` with the patterns used. Exit 2 before starting any sandbox.

Edge cases:

- A file matching two patterns appears once.
- A pattern that matches a directory ignores it (targets are files).
- Windows workspaces return POSIX-style target paths for `SB_TEST_TARGETS`; the command runs inside Linux/WSL2, so these paths are correct there.
- Case-sensitive matching by default; document that Windows filesystems may be case-insensitive.

---

## 6. Sharding plan

### 6.1 Algorithm

```ts
export interface ShardPlan {
  index: number;      // 0-based
  total: number;      // N
  targets: string[];  // empty shards are skipped after planning
}

export function planShards(targets: string[], shards: number): ShardPlan[];
```

Steps:

1. Validate `shards` is an integer in `1..64`.
2. Input targets must already be sorted by discovery. Sort defensively inside `planShards` with the same byte-order comparison.
3. For each target at sorted index `i`, add it to shard `i % shards`.
4. Return all N plans in index order. The runner skips plans with zero targets (marks them `skipped: true` and does not start a sandbox).

Example with 10 targets and `--shards 4`:

| Shard | Targets (indexes) |
|---|---|
| 0 | 0, 4, 8 |
| 1 | 1, 5, 9 |
| 2 | 2, 6 |
| 3 | 3, 7 |

Properties (test as invariants):

- Every target appears exactly once.
- Target counts differ by at most 1 across shards.
- The plan is identical across machines and runs for the same sorted target list.

### 6.2 Shard environment variables

Every shard gets these env vars merged on top of the clean sandbox env and user `--env` values (reserved names cannot be set by the user):

| Name | Value |
|---|---|
| `SB_SHARD_INDEX` | `"0"` to `"N-1"` (string) |
| `SB_SHARD_TOTAL` | `String(N)` |
| `SB_TEST_TARGETS` | Shard target paths joined by `"\n"` (trailing newline not required) |

The base SDK environment is still clean; these variables are added only through the run payload `env` field.

### 6.3 Passing targets to the command

Given base command argv `[cmd, ...args]` and shard targets `T`:

1. If `--no-targets`: use argv unchanged.
2. If any arg is exactly `{targets}`: replace that arg with the elements of `T` (expands to N argv entries). Multiple placeholders each expand.
3. If `{targets}` appears embedded inside an arg (for example `--files={targets}`):
   - With `--shell`: replace the substring with space-separated shell-quoted targets.
   - Without `--shell`: return a CLI error explaining to use a standalone `{targets}` arg, append mode, or `--shell`.
4. If no `{targets}` placeholder exists: append all targets to the end of argv.

Examples:

- `node --test` with targets → `node --test test/a.test.js test/b.test.js`
- `pytest {targets}` → `pytest tests/test_a.py tests/test_b.py`
- `go test -count=1` with no targets and `--no-targets` → unchanged

---

## 7. Execution engine

### 7.1 Runtime command wrappers

The daemon executes code, not argv. Use the existing `src/testing/wrappers.ts` (already shipped for MCP):

```ts
// Stable API already used by MCP command mode (do not change signatures):
export function buildCommandProgram(runtime: string, argv: string[]): string;
export function parseShellWords(input: string): string[];
export function normalizeRuntimeName(runtime: string): string;
```

`--shell` does not add a flag to `buildCommandProgram`. Instead, `sb test` builds one argv entry
`["/bin/sh", "-c", <quoted line>]`, where `<quoted line>` is the shell-quoted combination of the
resolved command args and targets, then calls `buildCommandProgram(runtime, argv)`.
If a helper is needed for that quoting, add it alongside the existing exports without changing them.

Wrapper behavior:

- Start the command with argv, stdin/stdout/stderr inherited from the sandbox process.
- No host shell. The only shell may be `/bin/sh` inside the sandbox with `--shell`.
- Propagate child exit code. Spawn failure (not found) exits 127. Permission failure exits 126.
- If the child dies from a signal, exit `128 + signalNumber` when the runtime can report it; otherwise exit 1. Daemon timeout kills the whole process tree anyway.
- Keep generated code well below the 1 MiB code limit (argv strings are small).
- Escape argv with a dedicated encoder per runtime. Unit tests must cover spaces, `'`, `"`, `\`, `$`, backticks, newlines, and non-ASCII text for every runtime. Never interpolate raw argv into code or shell text.

| Runtime | Wrapper approach |
|---|---|
| `node` | `child_process.spawnSync(cmd, args, { stdio: "inherit" })`; exit status; handle `result.error` → 127, signal → 128+signal. |
| `python` | `subprocess.run(args)`; `FileNotFoundError` → 127; negative return code → 128 + abs(code). |
| `bash` | Shell script with single-quote escaping per arg; `exec` the command. `--shell` uses `exec /bin/sh -c <quoted command line>`. |
| `ruby` | `system(*argv)` or `exec`; map missing command to 127 and signal status to 128+signal. |
| `php` | `proc_open` with argv array (no shell) or `passthru` with `escapeshellarg`; propagate exit code. Test on the installed PHP version. |
| `go` | Generated Go program using `os/exec`, `cmd.Stdin/Stdout/Stderr = os.Stdin/Stdout/Stderr`, `cmd.Run()`, exit code mapping; `os.Exit`. |
| `rust` | Generated Rust program using `std::process::Command`, `.status()`, exit code mapping. |
| `java` | Generated class using `new ProcessBuilder(args).inheritIO().start().waitFor()`, exit code mapping. |

Wrapper error convention: print one line `sb test: <error>` to stderr before exiting with 126/127.

### 7.2 Shard execution flow

```text
parse args -> validate -> discover targets -> plan shards
  -> for each non-empty shard in parallel:
       create Sandbox({workspace, runtime, cwd, limits, endpoint, token, env: user env})
       run wrapper program with env = user env + SB_SHARD_* + SB_TEST_TARGETS
       collect RunResult (stdout, stderr, exitCode, timedOut, fileDiffs, warnings)
       always kill() the sandbox in finally
  -> aggregate results -> render reporter -> write output -> exit code
```

Details:

- One `Sandbox` per shard. Do not share a `sandboxId` between shards.
- Each shard resolves its workspace to the same host directory. Linux uses one overlay lowerdir per session; macOS uses APFS clones.
- `--shards 1` uses the same code path (one shard, no special case needed beyond skipping the parallel scheduler).
- Parallel scheduler: start up to `--max-parallel` shard tasks at once (default: shard count). Keep results indexed by shard index regardless of completion order.
- Text mode streams output with `runStream`; JSON/JUnit modes use `run` (buffered) so reporter stdout stays clean. Both paths return the full accumulated stdout/stderr.
- Throw/timeout handling per shard:
  - `RunResult.timedOut === true`: mark shard failed with `timedOut: true`.
  - `exitCode !== 0`: mark shard failed.
  - SDK/daemon error (`SandboxError`): mark shard as infrastructure error with code/message; kill other shards; overall exit code 2.
  - `truncated`: keep `truncated: true` and add a warning line.
- `--fail-fast`: when one shard fails, set an abort flag; kill all other running shards concurrently; mark them `cancelled: true`; still print reports. Already finished shards keep their results.
- Resource note: per-shard limits multiply by N. Print a warning in text mode when `N > 1` and `N * memoryMiB` exceeds 2048 MiB? At least document in help: "Each shard gets its own limits; total use is N times."

### 7.3 Workspace changes

- Never call `commit()`. All shard writes stay in sandbox overlays and disappear when the sandbox is killed.
- JSON report includes each shard's `fileDiffs` metadata (paths/changes) so callers can see what a test wrote.
- Text mode prints one stderr warning if any shard produced file changes: `[sb test] N file change(s) discarded across shards`.
- If a volume is mounted read-write in more than one shard, print a warning: parallel tests can race on shared host directories.

### 7.4 Timeouts and cancellation

- `--timeout-ms` maps to per-run `timeoutMs` in the `Sandbox`/run options. Default 30000 (tests usually need more than the daemon's 5 s default). Validate 10–120000.
- The SDK request timeout is derived as `max(10_000, timeoutMs + 5_000)` (existing SDK behavior).
- Signal handling:
  - Install handlers for `SIGINT` and `SIGTERM` before starting shards.
  - On first signal: set aborted state, call `kill()` on every created sandbox concurrently, stop printing progress, restore no handlers, exit with `130` (SIGINT) or `143` (SIGTERM).
  - While cleanup runs, ignore repeated signals except a second signal forces immediate exit with the same code.
  - On normal completion, remove handlers.
  - `finally` blocks still kill each sandbox if a shard fails or throws.
- Bound cleanup: `Promise.allSettled` of kills, each with its own SDK timeout; do not hang forever if the daemon is unreachable.

### 7.6 Retry and partial runs

- `--retry N`: re-run only shards that failed (exit code 1) up to N extra times; keep the best (first success) result.
- `--only-failed FILE`: read a prior report JSON and run only shards whose `ok` is false; requires the same workspace and command.
- Retry and partial runs still respect `--fail-fast` and signal handling.

### 7.5 Stream prefixing (text mode)

When multiple shards stream:

- Prefix each complete line with `[shard i/N] `.
- Keep a per-shard, per-stream partial-line buffer; flush the remainder when the stream ends.
- Send all prefixed output to stdout for child stdout and stderr for child stderr.
- `--quiet` hides only `sb test` summary/warning lines, not child output.

---

## 8. Reports and schemas

### 8.1 JSON report (schema version 1)

```json
{
  "schemaVersion": 1,
  "ok": false,
  "exitCode": 1,
  "durationMs": 1840,
  "workspace": "/abs/project",
  "runtime": "node",
  "cwd": ".",
  "shards": 4,
  "command": ["node", "--test"],
  "targets": ["test/a.test.js", "test/b.test.js"],
  "shardResults": [
    {
      "index": 0,
      "total": 4,
      "targets": ["test/a.test.js"],
      "resolvedCommand": ["node", "--test", "test/a.test.js"],
      "skipped": false,
      "cancelled": false,
      "ok": true,
      "exitCode": 0,
      "durationMs": 1200,
      "timedOut": false,
      "truncated": false,
      "warmHit": true,
      "stdout": "...",
      "stderr": "...",
      "warnings": [],
      "fileDiffs": []
    }
  ]
}
```

Rules:

- `shardResults` has one entry for every shard index `0..N-1`, including skipped empty shards (`skipped: true`, `targets: []`, `exitCode: 0`, empty output).
- `exitCode` at the top is 0, 1, or 2 according to section 4.3. Signal exits do not write a final report unless cleanup finishes and a report is still possible; document best effort.
- Error shards include `error: { code, message }`.
- Keep stdout/stderr strings exactly as returned by the SDK (already bounded by daemon truncation flags).
- Top-level `command` is the user command argv before substitution. Each shard also includes `resolvedCommand`: the argv after target substitution (and shell quoting when `--shell` is used). Document that `resolvedCommand` aids reproduction and future tooling.
- Write `--output`/`--summary-json` atomically: write to `file + ".tmp-" + pid` in the same directory, then rename.

### 8.2 Text reporter

Output to stdout: child output (prefixed when `N > 1`). Final summary (stderr unless `--quiet`? Keep final summary on stdout for usability and report output; warnings on stderr):

```text
[sb test] 4 shards: 3 passed, 1 failed in 1840 ms
[sb test] shard 2/4 failed (exit 1): test/b.test.js
```

For a single shard, summary is one line. Exit code is the only machine contract; text format may evolve.

### 8.3 JUnit reporter

- Root `<testsuites name="sandbox-engine" tests="S" failures="F" skipped="K" time="seconds">`.
- One `<testsuite name="sb shard i/N" tests="1" failures="0|1" skipped="0|1" time="seconds" timestamp="ISO-8601">` per shard (including skipped empty shards with `skipped="1"` and one skipped testcase, or omit skipped empty shards? Include them as skipped testcases so counts match `--shards`).
- One `<testcase classname="sandbox-engine.shard" name="shard i/N (k targets)">` per shard. On failure, add `<failure message="exit code 1|timed out|cancelled" type="...">` with XML-escaped tail of stderr/stdout (cap at 64 KiB, add truncation marker).
- Add `<properties>` with `sb.runtime`, `sb.workspace`, and `<property name="sb.targets" value="..."/>` newline list or comma-separated; keep XML-escaped.
- XML escape `& < > " '` and strip invalid XML control characters. Always emit well-formed XML.
- Granularity note: v1 reports shard-level results because test-level output formats differ per runner. Per-test adapters (Node, pytest) are planned after v1.

### 8.4 Report destination rules

- `--reporter json` without `--output`: JSON only on stdout. All logs and warnings go to stderr.
- `--reporter junit` without `--output`: XML only on stdout. Logs to stderr.
- `--reporter text`: child output and summary on stdout, warnings on stderr.
- `--summary-json FILE`: always writes the JSON report, independent of `--reporter`/`--output`.
- In JSON/JUnit modes, child stdout/stderr are buffered and included in the report; they are not printed live unless a shard infrastructure error occurs (print diagnostic to stderr).

---

## 9. Code layout

```text
sdk/typescript/src/
  cli.ts                          # single-file CLI; add "test" case to dispatch + help
  cli/
    mcp.ts                        # already exists (Phase 2); sb mcp adapter
    test.ts                       # parse flags, call testing runner, map exit codes (new)
  testing/
    types.ts                      # TestTarget, ShardPlan, ShardResult, TestReport
    discover.ts                   # walker, glob matcher, presets, validation
    plan.ts                       # planShards, target argv expansion
    wrappers.ts                   # buildCommandProgram per runtime (stable exports)
    runner.ts                     # runTestSuite orchestration, cleanup, signals (no CLI side effects)
    reporters.ts                  # text, json, junit renderers, atomic write
    env.ts                        # reserved env vars, shard env builder
    policy-adapter.ts             # optional: bridge to MCP policy module for path/volume checks
    reporter-adapter.ts           # optional: per-test reporter adapter interface (v1 shard-level)
  testing/index.ts                # public library entry for runTestSuite (no CLI side effects)
sdk/typescript/test/
  testing-discover.test.ts
  testing-plan.test.ts
  testing-wrappers.test.ts
  testing-reporters.test.ts
  testing-runner.test.ts          # injected fake run function, no daemon
  cli.test.ts                     # extend with sb test mock-daemon cases
```

Public surface inside the SDK (not exported from package root unless useful; export types from an internal path or `src/testing/index.ts` for tests):

```ts
export interface RunTestSuiteOptions { /* CLI-resolved options */ }
export interface TestReport { /* schema above */ }
export async function runTestSuite(options: RunTestSuiteOptions): Promise<TestReport>;
```

Inject the shard executor (`runShard`) for unit tests so runner tests do not need a daemon. The CLI creates real `Sandbox` instances through the SDK.

---

## 10. Work breakdown and schedule

| Day | Tasks | Output |
|---|---|---|
| 1 | WP 1.1 types + target discovery (glob matcher, presets, exclusions, validation, tests). | `discover.ts` + tests pass. |
| 2 | WP 1.2 wrappers already exist (MCP); add sb test shell-line quoting helper and unit tests for quoting and exit code conventions; verify no MCP regressions. | Wrapper tests pass. |
| 3 | WP 1.3 live wrapper smoke where runtimes exist; keep MCP command-mode tests green. | All runtime wrapper tests pass. |
| 4 | WP 1.4 shard planner, target argv expansion, env builder, `sb test` flag parsing and help. | Plan/discovery/CLI unit tests pass. |
| 5 | WP 1.5 single sandbox runner, text and JSON reporters, `--output`, `--summary-json`, cleanup. | `sb test -w examples/task-cli -- node --test` passes live. |
| 6 | WP 1.6 parallel scheduler, `--fail-fast`, prefixed streaming, timeouts, signal cleanup. | `--shards 4` passes, fails, and cancels cleanly. |
| 7 | WP 1.7 JUnit reporter and XML validation; edge case tests (`N > targets`, empty discovery, bad flags). | Reporter tests pass. |
| 8 | WP 1.8 live tests on WSL2 and Windows launcher, docs (`docs/testing.md`, README updates), fix findings. | Acceptance checklist green. |

Task dependencies:

- 1.1 → 1.4 → 1.5 → 1.6 → 1.7 → 1.8.
- 1.2/1.3 can run parallel to 1.1; keep the existing wrapper exports stable (no `CommandSpec` API).
- 1.5 needs the CLI refactor entry from Phase 4 WP 4.1; if that is not ready, add the `test` case in the current `cli.ts` and move it later.

---

## 11. Test plan

### 11.1 Unit tests (no daemon)

Discovery:

- Node preset finds `.test.js`, `.test.mjs`, `.test.cjs`, `.spec.js`; excludes `node_modules`, `.git`, `dist`, `build`, `coverage`.
- Python preset finds `test_*.py`, `*_test.py`; excludes `.venv`, `venv`, `__pycache__`, `.tox`.
- `--files` replaces preset; repeated patterns deduplicate; sorting is stable byte order.
- Reject absolute patterns, `..` escape patterns, empty patterns.
- No matches returns `NO_TEST_TARGETS`.
- Symlinked directories are not followed.

Sharding:

- 0/1/many targets across N=1..64; invariant checks (each target once, counts differ by at most 1).
- `N > targets` produces empty skipped shards.
- Round-robin example from section 6 matches exactly.
- Invalid N (0, -1, 1.5, 65, NaN, text) rejected.

Command resolution:

- Standalone `{targets}` expands to multiple argv entries; append mode adds targets at the end; `--no-targets` leaves argv unchanged.
- Embedded `{targets}` without `--shell` is rejected; with `--shell` it is quoted.
- `--shell` quotes args and targets so spaces, `'`, `"`, `$()`, backticks, semicolons, and newlines stay inside the child argv. Verify by testing against a local fake command in unit tests or by inspecting the generated shell script.

Wrappers (reuse existing `mcp-command.test.ts`; add sb test cases):

- For each runtime, generated wrapper compiles/runs if the runtime is present locally; skip test with a clear message if absent.
- Exit code 0, custom exit code (for example 7), missing command (127), argument with special characters prints exact argv from child.
- Wrapper code size stays small for long argument lists.

Reporters:

- JSON snapshot matches schema version 1, includes skipped shards, error shards, cancelled shards.
- JUnit passes an XML parser (for example a small strict check or `xmllint` in CI when available); escaping tests for `& < > " '`, control characters, 64 KiB failure truncation.
- Atomic output: simulate write failure leaves existing file unchanged; successful write replaces file.

Runner (injected fake shard function):

- N shards start in parallel up to N; results preserve index order.
- Failure aggregation: all pass → 0; one fail → 1; timeout → 1 with `timedOut`; sandbox setup error → 2.
- `--fail-fast` cancels remaining shards and kills their sandboxes.
- Every created sandbox gets `kill()` called exactly once, including failure, timeout, setup error, and abort.
- `SB_SHARD_*` env is present; user attempts to set reserved names fail validation.

### 11.2 CLI tests (mock daemon)

Extend `sdk/typescript/test/cli.test.ts` style:

- `sb test` with missing command, unknown option, `--commit`, bad `--shards`, empty discovery → exit 2 and helpful stderr.
- Mock daemon receives RUN/RUN_STREAM payload with wrapper code, env vars, limits, volumes/secrets/networkAllow forwarded.
- Exit code passthrough from mock result.
- `--reporter json --output` writes file and stdout has no extra noise.
- `--summary-json` writes JSON when reporter is text or junit.
- `--help` lists all flags and examples.

### 11.3 Live tests

Linux/WSL2:

1. Start daemon with `/dev/shm` state, Linux Node on PATH.
2. `sb test -w examples/task-cli -- node --test` passes with `pass 7` in output.
3. `sb test -w examples/task-cli --shards 2 -- node --test` passes; every shard has 1 target; host has no new files.
4. Add a temporary workspace with 8 small tests (mix pass/fail):
   - all pass with `--shards 4`: exit 0, JSON shows 4 shards × 2 targets.
   - one failing file: exit 1, failing shard identified, no host changes.
   - one sleeping test with `--timeout-ms 500`: exit 1, `timedOut: true`, no worker processes left.
   - `--fail-fast` with a quick failing shard: other shards cancelled or finished; no leftover sessions.
   - send SIGINT while a slow shard runs: process exits 130, kill cleanup leaves zero sandboxes/helpers.
5. `--reporter junit --output /tmp/junit.xml` produces valid XML with expected suite/test counts.
6. `--files`, `--env`, `--volume`, `--secret`, `--network-allow` forwarding tests (volume write appears on host; secret is redacted; network allow works and default denies).
7. `--no-targets -- bash -c "echo custom"` style command works.
8. Wrapper live checks for each runtime installed on the host (`python3`, `bash`, `ruby`, `php`, `go`, `rustc`, `java`); skip clearly missing runtimes and record which were verified.

Windows launcher:

- Build `sandboxd-windows-amd64.exe` and `sandboxd-linux-amd64`, start the launcher, run `sb test` from Windows Node with a Windows temp workspace (`C:\...`), `--shards 2`, volume host path under Windows temp, secret from `--secrets-file`. Verify exit code, report files, and host tests after? No commit; verify host unchanged and volume write arrived.

macOS:

- Run the same live tests on a macOS GitHub runner (add to CI in Phase 4) or locally when hardware is available. Record result or mark unverified.

### 11.4 Acceptance tests (must pass to close the phase)

- [ ] `sb test -w examples/task-cli -- node --test` exits 0 and output includes `pass 7`.
- [ ] `sb test -w examples/task-cli --shards 2 -- node --test` exits 0 and JSON report shows targets split across two shards.
- [ ] Deterministic split property test passes for sizes 1–100 and shards 1–16.
- [ ] Passing, failing, timeout, `--fail-fast`, and SIGINT cases return the documented exit codes and leave zero sandboxes and zero runtime/helper processes.
- [ ] Host workspace is byte-identical after every test case.
- [ ] JSON and JUnit reports parse and match schema/counts.
- [ ] Windows launcher live test passes with Windows path mapping.
- [ ] `npm test` passes with new tests; `npm run build` succeeds.

---

## 12. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Wrapper code allows command injection on the host | Never run a host shell. Generate wrapper code with tested literal encoders. `--shell` only runs `/bin/sh` inside the sandbox. Add hostile-argument tests for every runtime. |
| Phase 1 changes break MCP command mode | Phase 2 is done and imports `buildCommandProgram`, `parseShellWords`, `normalizeRuntimeName`. Keep those signatures stable; add new helpers additively; run `mcp-command` and `mcp-tools` tests after any wrapper edit. |
| Runtime wrapper differs from daemon runtime resolution | Use the same runtime names as the daemon. Wrapper is executed by the daemon runtime itself; command lookup happens with the sandbox `PATH`. Live-test each installed runtime. |
| Parallel shards multiply memory and CPU | Document `N × limits`; validate limits; warn when limits are high. Users can lower `--memory-mib` per shard. |
| Shared volumes race between shards | Print a warning for read-write volumes with `--shards > 1`; document read-only volumes for parallel runs. |
| Log interleaving in text mode | Line-buffered prefixing per shard and stream; flush remainder at done. JSON/JUnit modes buffer output instead of streaming. |
| Orphan sandboxes after Ctrl+C or CLI crash | Kill in `finally`, abort handler kills all, second signal forces exit. Daemon idle reaper is the last resort. Test with live cancellation and check process lists and state dirs. |
| Plugin/test commands need shell syntax (pipes, redirects) | `--shell` opt-in with quoting; otherwise users can call `bash -c '...'` as the command itself. Document the rule. |
| Node 20 lacks modern glob APIs | Small documented glob subset in our own walker; unit tests; no new runtime dependencies. |
| JUnit consumers expect per-test cases | Document shard-level JUnit granularity in `docs/testing.md`; per-test adapters are a follow-up after v1. |
| Windows path differences | Use SDK path mapping for workspace and volumes; live test through the Windows launcher with Windows temp paths. |
| Local timing cache becomes stale or leaks paths | Make the cache optional and gitignored; store only durations and target counts; ignore cache read errors. |

---

## 13. Documentation deliverables

- `docs/testing.md`: CLI reference, presets, glob syntax, sharding algorithm, env vars, report schemas, limits, examples, Windows notes, JUnit granularity.
- `sdk/typescript/README.md`: add `sb test` section and examples.
- Root `README.md`: add `sb test` to feature list and quick start; link `docs/testing.md`.
- Help text in `sb test --help` matches the CLI table.

---

## 14. Handoff to later phases

- Phase 3 (GitHub Action) invokes `sb test` with `--shards`, `--reporter`, `--output`, and `--summary-json`. Keep the JSON schema and exit codes stable from this phase onward.
- Phase 2 (MCP) is complete and already uses `src/testing/wrappers.ts` for command mode. Keep `buildCommandProgram(runtime, argv)`, `parseShellWords`, and `normalizeRuntimeName` exports stable; if `sb test` needs new helpers, add them without changing these signatures.
- Phase 4 docs and CI dogfooding use the live commands and acceptance cases from this document.
- If test-level JUnit is requested later, add an adapter layer without changing schema version 1 fields.
