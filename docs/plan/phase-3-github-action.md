# Phase 3 — GitHub Action

| Field | Value |
|---|---|
| Duration | 5–7 working days |
| Depends on | Phase 1 (`sb test`), Phase 2 not required; Phase 4 WP 4.3 release assets (local-build mode works before then) |
| Unlocks | One-step CI adoption, CI dogfooding in Phase 4 |
| Deliverable | Composite `action.yml` plus helper scripts at repo root; works on Linux and macOS GitHub-hosted runners |

---

## 1. Goal

Give teams one workflow step that runs sharded sandboxed tests in GitHub Actions:

```yaml
- uses: Migratedboy/nimpbox@v1
  with:
    command: node --test
    shards: 4
    report: junit
    report-path: junit.xml
```

The action installs the engine, verifies downloaded binaries against release checksums, starts a private daemon per job, runs `sb test`, writes a job summary, uploads the report, and always stops the daemon and deletes temporary secrets.

Out of scope for v1:

- Windows hosted runners (use local Windows/WSL2 instead).
- Publishing results as PR comments or checks (requires write permissions; fork PRs must stay safe).
- Hosted SaaS service or caching service beyond normal GitHub Actions caching.
- Building the daemon on every user job (release assets are used; source build is only for `use-local` dev mode).

---

## 2. Deliverables

- [ ] Root `action.yml` (composite action) with documented inputs and outputs.
- [ ] `action/run.mjs` orchestrator (Node standard library only) and `action/lib.mjs` helpers.
- [ ] Release download with OS/arch detection and `SHA256SUMS` verification; clear error on missing asset or bad checksum.
- [ ] Per-job random token; token passed through environment only, never argv/logs.
- [ ] Secrets JSON file created with mode `0600` in a `0700` temp directory; always deleted.
- [ ] Free loopback port selection; daemon start, `PING` readiness wait, log capture, and guaranteed stop in `finally` + signal handlers.
- [ ] Runs `sb test` with all supported flags; writes `$GITHUB_STEP_SUMMARY`; sets action outputs; returns the test exit code.
- [ ] Report + daemon log artifact upload (`actions/upload-artifact@v4`) controlled by inputs.
- [ ] Self-test workflows on `ubuntu-latest` and `macos-latest` using `use-local: true`; failure-path and cleanup tests.
- [ ] `docs/github-action.md` with workflow examples, input/output reference, runner requirements, secrets guide, and troubleshooting.
- [ ] Fork PR safety verified (workflow with no secrets passes).

---

## 3. Action interface

### 3.1 Inputs

| Input | Default | Required | Meaning |
|---|---|---|---|
| `version` | `latest` | No | Release/npm version. Accepts `latest`, `1`, `1.2.3`, or `v1.2.3`. `latest` resolves the newest non-prerelease release. |
| `command` | `node --test` | No | Test command line. Split into argv with a shell-word parser (quotes supported; no shell expansion, pipes, or redirects). |
| `runtime` | `node` | No | Runtime name passed to `sb test -r`. |
| `workspace` | `.` | No | Workspace path (relative to `GITHUB_WORKSPACE` or absolute). |
| `shards` | `1` | No | Shard count 1–64 passed to `sb test --shards`. |
| `cwd` | `.` | No | Relative working directory inside workspace. |
| `files` | empty | No | Newline-separated target globs; each line becomes one `--files` flag. Empty uses runtime preset. |
| `timeout-ms` | `30000` | No | Per-shard timeout passed to `--timeout-ms`. |
| `memory-mib` | empty | No | Per-shard memory cap; pass `--memory-mib` only when set. |
| `cpu` | empty | No | Per-shard CPU cap; pass `--cpu` only when set. |
| `network-allow` | empty | No | Newline-separated `host[:port]` entries; each becomes `--network-allow`. |
| `secrets` | empty | No | Newline-separated secret names. Each name must exist as an environment variable on the runner with the same name. Empty means no secrets file. |
| `env` | empty | No | Newline-separated `KEY=VALUE` pairs; each becomes `--env`. Empty values allowed (`KEY=`). |
| `report` | `junit` | No | `junit`, `json`, or `text`, passed to `--reporter`. |
| `report-path` | `sandbox-report.xml` | No | Runner path for the report; passed to `--output`. Relative paths resolve under `GITHUB_WORKSPACE`. |
| `allow-degraded-fs` | `false` | No | Pass `--allow-degraded-fs` to the daemon (weaker fallback only). Default fail-closed. |
| `upload-artifact` | `true` | No | Upload report and daemon log as a workflow artifact. |
| `artifact-name` | `sandbox-report` | No | Artifact name. Use unique names per matrix job. |
| `use-local` | `false` | No | Developer/self-test mode: build `sandboxd` from this checkout and use `sdk/typescript` instead of npm/release downloads. Not for external users. |

Validation rules:

- Unknown/malformed values fail fast with a clear error before downloading or starting anything (`shards`, `timeout-ms`, `runtime`, `report`, `allow-degraded-fs`, `upload-artifact` boolean parsing).
- `report` `text`: report goes to stdout; `report-path` not written as a file. Action still writes the summary JSON to temp for the job summary.
- `version` validation: regex `^(latest|\d+(\.\d+){0,2}|v\d+\.\d+\.\d+)$`. Reject empty/other forms.
- `secrets` names validated as POSIX env names (same rule as daemon) before writing the JSON.
- `files`, `network-allow`, `secrets`, `env` split on `\r?\n`, trim, ignore blank lines.
- `command` parser: whitespace splits words; single and double quotes group; backslash escapes next char inside double quotes and outside quotes. Reject unterminated quotes. No variable expansion, globbing, pipes, `&&`, or redirects. Document that users who need shell syntax should pass a script command explicitly, for example `command: bash scripts/test-in-sandbox.sh`.

### 3.2 Outputs

| Output | Example | Meaning |
|---|---|---|
| `result` | `passed` or `failed` | Overall test outcome. Setup errors set `failed`. |
| `exit-code` | `0`, `1`, `2` | `sb test` / setup exit code (see Phase 1). |
| `report-path` | `/home/runner/work/repo/repo/junit.xml` | Absolute path to the report file (empty when `report: text`). |
| `daemon-log` | `/home/runner/work/_temp/sandboxd-....log` | Path to captured daemon stdout/stderr log. |

Set outputs in `run.mjs` by appending `name=value` lines to `process.env.GITHUB_OUTPUT`.

---

## 4. Composite action design

### 4.1 Files

```text
action.yml                    # root composite action: 2 steps (run + upload artifact)
action/
  run.mjs                     # single orchestrator: validate, install, start, test, summary, cleanup
  lib.mjs                     # pure helpers: version/asset resolution, command parser, flag builder, checksum, state, summary
  test/
    lib.test.mjs              # node --test unit tests for pure helpers
    run.integration.test.mjs  # local dry-run tests with stub daemon/CLI
docs/
  github-action.md
.github/workflows/
  action-selftest.yml         # pass/fail/local-mode workflow tests (can be added in Phase 4 CI dogfooding)
```

`action.yml`:

```yaml
name: Sandbox Engine Test
description: Run sharded tests inside nimpbox on GitHub Actions
author: Migratedboy
branding:
  icon: box
  color: blue
inputs: { ... section 3.1 ... }
outputs: { ... section 3.2 ... }
runs:
  using: composite
  steps:
    - id: test
      name: Run tests in sandbox
      shell: bash
      env:
        INPUT_VERSION: ${{ inputs.version }}
        INPUT_COMMAND: ${{ inputs.command }}
        ... all inputs ...
        GITHUB_TOKEN: ${{ github.token }}
      run: node "$GITHUB_ACTION_PATH/action/run.mjs"
    - name: Upload sandbox test report
      if: always() && inputs.upload-artifact == 'true'
      uses: actions/upload-artifact@v4
      with:
        name: ${{ inputs.artifact-name }}
        path: |
          ${{ steps.test.outputs.report-path }}
          ${{ steps.test.outputs.daemon-log }}
        if-no-files-found: warn
        retention-days: 14
```

Notes:

- Pass `github.token` only to read public release metadata if needed; do not write it to disk or logs. For public repositories unauthenticated requests may work; for rate-limit safety, using the job token for GitHub API read calls is fine. Document `permissions: contents: read` in examples.
- Composite actions cannot have a `post` step. Therefore `run.mjs` is a **single long-lived process** that owns the daemon child and runs tests, with cleanup in `finally` plus `SIGINT`/`SIGTERM` handlers. When the step ends normally, fails, or is cancelled, Node performs cleanup before exit. The artifact upload step runs after and only reads files (report + log). Secrets are already deleted before upload.
- The upload step gets report/daemon-log outputs from step `test`; if `run.mjs` exits nonzero, step outputs written before exit are still available to `always()` steps.

### 4.2 `run.mjs` execution flow

```text
1. parse env inputs -> validate (pure functions in lib.mjs)
2. resolve paths: workspace abs (GITHUB_WORKSPACE + input), report path abs, temp dir = RUNNER_TEMP/sb-action-<random>
3. resolve release tag/version; resolve platform asset name; resolve CLI command (local mode vs npm)
4. install:
   - local mode: run `go build -o <tmp>/sandboxd ./cmd/sandboxd` in GITHUB_WORKSPACE; CLI = `node sdk/typescript/dist/cli.js` (build if dist missing: npm ci && npm run build)
   - normal mode: download daemon asset + SHA256SUMS from release tag; verify sha256; chmod 0755; install npm package into <tmp>/npm (npm install --prefix <tmp>/npm --no-save nimpbox@<version>) -> CLI = <tmp>/npm/node_modules/.bin/sb; resolve with node to avoid .cmd issues? On Linux/macOS `.bin/sb` symlink works.
5. generate token (randomBytes(24).toString("hex")) if daemon needs one; always generate per job for loopback TCP
6. secrets file: if secret names present, read each from process.env (fail with missing name list if missing/empty), write JSON to <tmp>/secrets.json mode 0600 inside 0700 dir
7. choose free port on 127.0.0.1 (net.createServer listen(0) -> port -> close)
8. start daemon: spawn daemonBin ["serve", "--listen", "tcp://127.0.0.1:<port>", ("--secrets-file", secretsPath)?, ("--allow-degraded-fs")?, "--idle-ttl", "120"], env {...process.env, SANDBOX_ENGINE_TOKEN: token, SANDBOX_ENGINE_ENDPOINT: endpoint, SANDBOX_ENGINE_TOKEN...}, stdio: ignore stdin, log fd for stdout+stderr, detached false
9. readiness: loop up to 30 s: call `sb ping --endpoint <endpoint> --token <token>` or direct client; success -> ready; if daemon exited -> fail with log tail; sleep 250 ms
10. run sb test:
    args = ["test", "-w", workspace, "-r", runtime, "--cwd", cwd, "--shards", shards, "--timeout-ms", timeout,
            ("--files", each), ("--memory-mib", ...), ("--cpu", ...), ("--network-allow", each), ("--secret", each), ("--env", each),
            "--reporter", report, "--output", reportPath (unless text), "--summary-json", summaryJsonPath,
            "--endpoint", endpoint, "--token", token? (use env instead), "--", ...commandArgv]
    spawnSync(cli, args, { stdio: "inherit", env: {...process.env, SANDBOX_ENGINE_ENDPOINT: endpoint, SANDBOX_ENGINE_TOKEN: token} })
11. write step summary from summary JSON (if present) or from exit/status; write GITHUB_OUTPUT lines
12. cleanup in finally: stop daemon (SIGTERM, wait 5 s, SIGKILL), delete secrets file, delete temp npm/state dirs; keep daemon log
13. exit with test exit code (or 1 for setup errors, 2 for input validation? Use 2 for input validation, 1 for other setup failures, test exit code otherwise)
```

Details:

- **Token handling**: never put the token in daemon argv or `sb` argv. Pass `SANDBOX_ENGINE_TOKEN` in env to the daemon and to the CLI child. For `sb ping`, the CLI reads env token. Logs and summary never print env or token.
- **Secrets handling**:
  - Read values only from `process.env[name]`. Never write values to logs, errors, or outputs.
  - Write JSON with `fs.writeFileSync(secretsPath, JSON.stringify(map), { mode: 0o600 })` after creating the temp dir with `fs.mkdtempSync(join(tmpRoot, "sb-action-"))` and `chmodSync(dir, 0o700)`.
  - Missing env var: fail before starting the daemon with message `missing secret env var: NAME` (names are not sensitive).
  - Delete file in `finally`, even on failure. Log cleanup errors to stderr without values.
- **Daemon log**: file path recorded as output and kept for artifact upload; written with mode `0600`. Tail (last 40 lines) printed to stderr when startup or readiness fails. Log may contain warnings (degraded FS, cgroup) but never secrets (daemon redacts secret values; verify in tests).
- **Free port**: bind port 0 on `127.0.0.1`, read port, close listener, start daemon immediately. If daemon fails to bind, retry once with a new port (rare race).
- **Wait loop**: ping using the CLI or direct framed client; timeout 30 s; check daemon exit status each iteration; clear error message with hints (kernel/userns requirements, `allow-degraded-fs`, daemon log path).
- **Signal/cancellation handling**: install `SIGINT`/`SIGTERM` handlers that set a cancelled flag, kill daemon child (send same signal then SIGKILL after grace), delete secrets, and exit 130/143. Node's `spawnSync` for `sb test` blocks signal callbacks until the child returns; if cancellation is required immediately, use async `spawn` with `stdin: inherit, stdio: inherit` and await close, so signals can kill the test child too. Use async spawn and process-group kill (`detached: true` for child? On POSIX spawn test CLI with detached true and kill -pid group) so cancellation stops running shard processes cleanly; the daemon's sandboxes are killed next. Document/test.
- **Idle TTL**: pass `--idle-ttl 120` to daemon so even a hard runner kill expires sessions quickly (job timeout/cancel edge case).
- **Temp location**: use `RUNNER_TEMP` when present, else `os.tmpdir()`. Do not write secrets inside the checked-out repo.
- **Exit codes**: input validation → 2 with clear stderr; install/download/checksum/daemon startup → 1 with clear stderr; tests run → return `sb test` exit code (0/1/2/130/143).

### 4.3 Release resolution and asset naming

Asset names produced by Phase 4 release workflow:

| Runner | Asset |
|---|---|
| Linux x64 | `sandboxd-linux-amd64` |
| Linux arm64 | `sandboxd-linux-arm64` |
| macOS x64 | `sandboxd-darwin-amd64` |
| macOS arm64 | `sandboxd-darwin-arm64` |

Checksums: `SHA256SUMS` at release assets. Format: standard `sha256sum` lines `<hex><two spaces><asset-name>`.

Resolution algorithm:

1. Determine platform key from `process.platform` and `process.arch` (`linux`/`darwin` + `x64`/`arm64`; map `x64` → `amd64`, `arm64` → `arm64`). Unsupported platform → clear error naming supported runners.
2. Determine release tag:
   - `version` starts with `v`: use as tag (`v1.2.3`).
   - `version` is semver without `v`: prefix `v`.
   - `version` is major like `1`: query GitHub releases and find newest non-prerelease tag starting `v1.`.
   - `latest`/empty: follow redirect from `https://github.com/Migratedboy/nimpbox/releases/latest` to get the tag (no API rate limit), or use GitHub API with job token.
3. Download base: `https://github.com/Migratedboy/nimpbox/releases/download/<tag>/<asset>` and `.../SHA256SUMS`.
4. Retry downloads up to 3 times with short backoff on network errors/5xx. 404 → clear error: version/tag not found or release assets missing.
5. Verify checksum in Node using `crypto.createHash("sha256")` against the matching line in `SHA256SUMS`; do not rely on `sha256sum`/`shasum` being installed (consistent across Linux/macOS). Mismatch/missing line → fail without executing binary.
6. Save binary under the temp dir, `chmod 0755`, and execute `--version` as a smoke check.

CLI installation:

- Normal mode: run `npm install --prefix <tmp>/npm --no-save --ignore-scripts nimpbox@<version-without-v>` using the runner's npm and Node ≥ 20. Allow `--ignore-scripts` because the package has no install scripts. CLI path: `<tmp>/npm/node_modules/nimpbox/dist/cli.js`, invoked with `process.execPath` (node). Verify `sb --version` works. Version must match daemon version; mismatch is an error. (Action checks versions with a clear message; see Phase 5 version alignment.)
- Local mode (`use-local: true`): build daemon from `GITHUB_WORKSPACE` with Go (runner has Go or use `actions/setup-go` before the action? Hosted runners have Go preinstalled; if `go` missing, error clearly). Build TS SDK if `sdk/typescript/dist/cli.js` is missing (`npm ci` or `npm install` then `npm run build` in `sdk/typescript`). CLI = local `dist/cli.js`. Version check skipped or compared to local package version.
- CLI invocation: always `process.execPath` + `cliJsPath` so the npm `.bin` shim is not needed.

### 4.4 Running `sb test` and writing outputs

Build argv from inputs in this fixed order (pure helper `buildTestArgs(inputs)` with unit tests):

```text
["test", "-w", workspaceAbs, "-r", runtime, "--cwd", cwd, "--shards", shards,
 "--timeout-ms", timeoutMs,
 ...files.flatMap(f => ["--files", f]),
 ...(memoryMiB ? ["--memory-mib", memoryMiB] : []),
 ...(cpu ? ["--cpu", cpu] : []),
 ...networkAllow.flatMap(n => ["--network-allow", n]),
 ...secrets.flatMap(s => ["--secret", s]),
 ...envPairs.flatMap(e => ["--env", e]),
 "--reporter", report,
 ...(report === "text" ? [] : ["--output", reportAbs]),
 "--summary-json", summaryPath,
 "--", ...commandArgv]
```

Environment for the child: inherit runner env plus `SANDBOX_ENGINE_ENDPOINT` and, when a token exists, `SANDBOX_ENGINE_TOKEN`. Do not add endpoint/token flags to argv.

Streaming: use async `spawn` with `stdio: "inherit"` so test output appears live in the job log. Capture the exit code from the `close` event (map signal to 130/143 if needed).

Outputs and summary:

- Read `summaryPath` JSON (Phase 1 schema) when present.
- Write markdown to `process.env.GITHUB_STEP_SUMMARY`:
  - Heading `## Sandbox tests: passed/failed`
  - Table: runtime, workspace, shards, targets, duration, report type.
  - Per-shard rows: index, targets count, result (passed/failed/skipped/cancelled), exit code, duration, failed target names.
  - Warning list (truncated): degraded FS, shared volumes, truncation.
  - On setup failure: heading, short error, daemon log path, hint and requirements link.
- Write `GITHUB_OUTPUT` lines: `result=passed|failed`, `exit-code=<n>`, `report-path=<abs or empty>`, `daemon-log=<abs>`.
- Outputs must be single-line values; escape newlines `%0A`/`%0D` per GitHub format if any path contains them.

Artifact upload:

- Composite step 2 (`if: always() && inputs.upload-artifact == 'true'`). Paths: `steps.test.outputs.report-path` and `steps.test.outputs.daemon-log`. `if-no-files-found: warn`; `retention-days: 14`.
- Report/daemon log files must exist when paths are non-empty. If setup fails before report creation, report path output is empty; upload step still uploads daemon log if present.

---

## 5. Security and fork PR safety

- **No repository secrets required** for normal runs. Workflows use `permissions: contents: read`.
- **Fork PRs**: `pull_request` runs untrusted code inside the sandbox. The action never uses `pull_request_target`. It never posts comments or checks (no write token). Secrets listed in the `secrets` input come only from env explicitly set by the workflow; fork PRs do not receive repository secrets, so those env vars are absent and the action fails clearly if a listed secret is missing.
- **Token**: random per job, environment only, never printed, never written to logs/summary/reports. Daemon listens only on `127.0.0.1`.
- **Secrets file**: mode `0600` in `0700` temp directory outside the repo, deleted in `finally` and on signals. Values never echoed, never written to `GITHUB_OUTPUT` or summary.
- **Downloads**: release binary checksum verified with Node crypto before execution; version tag and asset name strictly validated/constructed (no shell interpolation). No `eval`, no shell for downloads. CLI installed with `--ignore-scripts`.
- **Command parsing**: `command` becomes argv via a shell-word parser; no shell expansion. This avoids workflow-input command injection into runner shell. User-supplied inputs are passed as separate argv entries to `sb test`.
- **Third-party actions**: `actions/upload-artifact` pinned to a major version in docs and to a commit SHA in this repo's own workflows where practical.
- **Logs**: daemon log redacts secret values (existing daemon behavior); tests assert no secret value appears in daemon log, summary, report, or stdout/stderr captured.

---

## 6. Runner requirements and validation

Linux GitHub-hosted runners (`ubuntu-latest`):

- Kernel supports unprivileged user namespaces, overlayfs mounts in user namespaces, `/dev/shm` or tmpfs upperdir, and Landlock (optional if `allow-degraded-fs: true`).
- Validate early with a tiny workflow job that starts the daemon and runs a trivial `sb run` on `ubuntu-latest` (coordinate with Phase 4 runner spike/requirements doc). Record exact runner image/kernel and results in `docs/runner-requirements.md`.
- If user namespaces or overlayfs are unavailable: fail with a clear error listing required features and point to `allow-degraded-fs` only as a weaker fallback (default stays false). Do not silently weaken isolation.

macOS GitHub-hosted runners (`macos-latest`):

- Uses Seatbelt + APFS clone backend (already exercised by repository macOS smoke job). Validate the same trivial run and `sb test --shards 2`.
- APFS clone support is present on hosted runners; if `cp -c` fails, daemon falls back to `cp -R` (existing behavior) and continues.

Windows:

- Not supported by the Action in v1. Docs explain local Windows usage via WSL2 launcher, MCP server, and CLI.

---

## 7. Work breakdown and schedule

| Day | Tasks | Output |
|---|---|---|
| 1 | `action/lib.mjs` pure helpers: input parsing/validation, version/tag/asset resolution, command parser, argv builder, summary builder; comprehensive `node --test` unit tests. | Lib tests pass. |
| 2 | `action/run.mjs`: install path (normal + local), checksum verification, temp dir/secrets/token/port setup. Test with fake release server or local mode. | Download + verify + CLI + local daemon start work. |
| 3 | Daemon start, readiness wait, log capture, failure diagnostics, cleanup on normal exit and signals. | Start/stop/cleanup tests pass. |
| 4 | Run `sb test` with all flags, stream output, write summary/outputs, artifact integration, exit codes. | Local full run on `examples/task-cli` with shards 2 passes. |
| 5 | `action.yml` composite definition; `.github/workflows/action-selftest.yml` (pass on Linux + macOS local mode; failing test path; cleanup check). | Self-test workflows pass. |
| 6 | Failure paths: missing asset, bad checksum, daemon start failure, missing secret, fork PR (no secrets), cancellation. Docs `docs/github-action.md`. | Acceptance checklist green. |

---

## 8. Test plan

### 8.1 Unit tests (`action/test/lib.test.mjs`)

- Input validation: bad shards (`0`, `65`, `abc`), bad timeout, bad runtime, bad report, boolean parsing (`true/false/1/0/yes/no`), version regex cases.
- Command parser: simple spaces, single/double quotes, escaped characters, empty argv, unterminated quote error, pipes/redirects treated as literal args (documented).
- List inputs: newline/CRLF splitting, trimming blanks, env with `=` in value, invalid secret names, invalid env names.
- Version/tag resolution: `latest`, `1`, `1.2.3`, `v1.2.3`, invalid `../../x`, asset mapping for linux/darwin x64/arm64, unsupported platform error.
- Checksum parsing: matching asset, missing asset, malformed file, mismatch.
- Test argv builder: flag order and optional omission; report text has no `--output`; summary path always present; endpoint/token never in argv.
- Summary markdown builder: all pass, some fail, timeout, cancelled, skipped shards, setup error, escaping markdown table pipes/newlines.

### 8.2 Integration tests (local, no GitHub needed)

- Run `action/run.mjs` in local mode against `examples/task-cli` with a stub or real daemon built locally:
  - pass case: exit 0, report file exists, summary file written, outputs file has `result=passed`, daemon process not running after exit, secrets file removed, daemon log exists.
  - fail case: temporary workspace with failing test → exit 1, report has failure, `result=failed`, cleanup done.
  - invalid input: exit 2 before temp/secrets/daemon creation.
  - missing secret env: exit 1 with secret name in error, no secret value anywhere in logs.
  - cancelled signal: start with a sleeping test, send SIGTERM to `run.mjs`, verify exit 143, daemon and test child stop, secrets removed.
  - mock release server (local HTTP) serving assets + SHA256SUMS: success and bad checksum failure.

### 8.3 GitHub workflow self-tests (`.github/workflows/action-selftest.yml`)

Jobs (use `use-local: true` so no published release is required):

1. `linux-pass`: `ubuntu-latest`, checkout, setup Node 20, `uses: ./` with `command: node --test`, `workspace: examples/task-cli`, `shards: 2`, `report: junit`, `report-path: sb-report.xml`; verify exit and artifact upload.
2. `macos-pass`: `macos-latest`, same flow (validates Seatbelt backend on hosted runner).
3. `secrets-summary`: env secret from a non-sensitive dummy value; verify redaction in output and summary; verify secret temp file gone (cleanup script check).
4. `failure-path`: invoke `action/test` helpers or a dedicated local script inside the workflow to assert failing exit code and cleanup without failing the repository's main CI unexpectedly (for example a workflow job that runs integration script and checks expected failure).
5. `actionlint`: lint `action.yml` and workflows (install actionlint binary or run pinned action; fail on findings).

Cancellation cannot be reliably automated in a hosted workflow; test SIGTERM locally in the integration test and document manual verification.

### 8.4 Release-install smoke (after Phase 4 release workflow)

- Manual or workflow job downloads real release assets for each platform, verifies checksum, and runs action's resolver; run action in a separate public test repo with a real `@v1` tag/workflow. Check pass, failure, artifact, summary, and cleanup.

### 8.5 Acceptance criteria

- [ ] A fresh public repo adds the workflow snippet (checkout, setup-node, action, upload artifact) and runs sharded tests on `ubuntu-latest` and `macos-latest`.
- [ ] Passing suite: job passes, report artifact uploaded, summary table correct, daemon stopped, temp secret file deleted.
- [ ] Failing suite: job fails with test exit code, report lists failure, artifact uploaded, cleanup done.
- [ ] Missing asset, bad checksum, unsupported platform, daemon startup failure, missing secret each fail with an actionable message and no secret value in logs.
- [ ] Cancellation/SIGTERM test leaves no daemon or test child processes and deletes secrets.
- [ ] Fork PR workflow with no secrets passes; no write permissions required.
- [ ] `node --test action/test/` passes; `actionlint` passes; self-test workflows pass.

---

## 9. Risks and mitigations

| Risk | Mitigation |
|---|---|
| GitHub-hosted Linux runner lacks userns/overlayfs/Landlock | Validate in day-one spike; clear diagnostics; document required kernel features; optional explicit degraded fallback only. |
| Composite action cannot define post-cleanup | Single long-lived Node orchestrator owns daemon lifecycle; `finally` + signal handlers; idle TTL 120 s as last resort; ephemeral runner cleanup. |
| Cancellation kills step before cleanup | Handle SIGINT/SIGTERM in Node; spawn test child in its own process group and kill group on cancel; test locally with SIGTERM; hard runner kill still bounded by idle TTL/ephemeral VM. |
| Secrets leaked through logs/reports/env | Names-only forwarding to daemon, temp file `0600` outside repo, delete in `finally`, never pipe values, assert redaction in tests. |
| Download supply-chain attack | HTTPS release assets + SHA256SUMS verification in Node crypto; strict tag/asset validation; no shell; verify `--version` and version match. |
| Action version vs daemon version mismatch | Version input controls both; verify CLI and daemon versions match; fail on mismatch with clear message. |
| npm install failure or slow network | Retry with backoff; use `--ignore-scripts`; local mode for repo self-tests; log clear error. |
| Hosted macOS differences (APFS clone, Seatbelt) | Self-test job on `macos-latest`; existing macOS smoke covers backend; verify early. |
| Artifact upload when report missing | `if: always()` with `if-no-files-found: warn`; daemon log still uploaded on setup failure. |
| Windows runners not supported | Document clearly; Action errors with clear message on unsupported platform; provide local Windows/WSL2 path. |

---

## 10. Documentation deliverables

`docs/github-action.md`:

- Minimal workflow example (Node), plus Python example with `setup-python` and `pytest`? (Python runner wrapper supports pytest via `command: pytest`; action works if Python is installed on runner; docs show setup-python step).
- Full input/output tables from section 3.
- Secrets guide: how to pass env secrets; fork PR behavior; no repo secrets required.
- Runner requirements (link to `docs/runner-requirements.md`).
- Troubleshooting: missing release asset, checksum mismatch, daemon startup failure, degraded FS, artifact missing, cancellation cleanup.
- Version pinning (major `v1`, exact tag, SHA) and artifact retention.
- Security notes and permissions (`contents: read`).

Update README and `sdk/typescript/README.md` short sections linking to the guide.

---

## 11. Handoff

- Phase 4 owns the release workflow that produces the exact asset names and `SHA256SUMS` consumed here, plus CI dogfooding findings.
- Phase 5 runs release-install smoke from a separate public repo, verifies checksum failure paths and all hosted runner matrices, and finalizes docs.

## 12. Missing prerequisites and corrections

These items are not fully covered by the plan above but are necessary for Phase 3 to work.

- **Release assets:** normal mode needs the Phase 4 release workflow to publish daemon binaries and `SHA256SUMS`. Until that exists, use `use-local: true`.
- **Version alignment:** align `protocol.Version` (`0.2.0`), the npm package version (`0.2.1`), and the Python package version (`0.1.0`) before release. The action's version check expects them to match.
- **Daemon smoke check:** use `sandboxd version`, not `--version`; the daemon has no `--version` flag.
- **Network allow flag:** when `network-allow` is non-empty, pass `--allow-network` to `sb test` in addition to `--network-allow` entries.
- **Node version:** require Node 20 or newer on the runner. Add an `actions/setup-node` step or document this requirement.
- **npm install resilience:** retry `npm install` on network failure, not only binary downloads.
- **Local test env:** set `GITHUB_OUTPUT` and `GITHUB_STEP_SUMMARY` to temp files when running `run.mjs` locally.
- **npm publish:** normal mode needs the `nimpbox` npm package published before external users can install it.
