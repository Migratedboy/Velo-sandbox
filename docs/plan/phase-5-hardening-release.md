# Phase 5 — Hardening, end-to-end verification, and v1 release

| Field | Value |
|---|---|
| Duration | 4–6 working days |
| Depends on | Phases 1–4 complete or feature-complete |
| Unlocks | Public `v1.0.0` release of daemon, SDKs, CLI, MCP server, GitHub Action |
| Deliverable | Verified cross-platform release with docs, security review, and post-release smoke |

---

## 1. Goal

Prove that sharded tests, the MCP server, the GitHub Action, and shared tooling work together on every supported platform. Close security and reliability gaps. Measure performance. Align versions. Publish `v1.0.0` with checksums, npm/PyPI packages, docs, and a rollback plan.

---

## 2. Deliverables

- [ ] Full verification matrix green on Linux/WSL2, macOS CI runner, and Windows launcher (Windows Node client + WSL daemon).
- [ ] Security review complete: MCP policy, path handling, secrets/token handling, Action download/secrets/fork safety, wrapper quoting, supply chain.
- [ ] Stress and cleanup tests pass: parallel shards, cancellation, timeouts, daemon auto-start conflicts, no orphan processes/sockets/sessions/temp secret files.
- [ ] Performance measurements recorded for serial vs sharded runs, warm/cold, MCP warm calls, and Action overhead.
- [ ] `sb doctor` complete and documented.
- [ ] Versions aligned across Go daemon, TS package/CLI, and Python package; compatibility checks in CLI/MCP/Action.
- [ ] Docs complete and examples validated (configs, workflow YAML, commands).
- [ ] Release workflow produces `v1.0.0` assets + `SHA256SUMS`; npm and PyPI published; post-release smoke passes from public artifacts.
- [ ] Test Action in a separate public repository with a real `@v1` workflow (pass, fail, artifact, cleanup).
- [ ] Roadmap/plan statuses updated; changelog/release notes written.

---

## 3. Cross-platform verification matrix

### 3.1 Matrix

| Platform | How tested | What runs |
|---|---|---|
| Linux (WSL2 Ubuntu) | Local WSL2 + GitHub `ubuntu-latest` | Go tests/race, TS/Python unit tests, live smoke, mini project, proxy smoke, sharded `sb test`, `sb doctor --run/--all-runtimes`, MCP stdio live test, Action local mode |
| macOS | GitHub `macos-latest` (record runner version) | Go tests, SDK tests, live macOS smoke, sharded `sb test`, MCP option/policy/mock stdio tests, Action local mode, `sb doctor --run` |
| Windows | Windows host + WSL2 launcher (`sandboxd-windows-amd64.exe` + `sandboxd-linux-amd64`) | Mini project, sharded `sb test` from Windows Node with Windows workspace/volume paths, MCP stdio with Windows paths and TCP endpoint, `sb doctor`, Action helper against Windows? (Action itself is Linux/macOS only; validate local-mode helper behavior on Windows only if planned; otherwise mark not supported and verify CLI/MCP) |
| Release artifacts | Post-release smoke on `ubuntu-latest` + `macos-latest` | Download from public GitHub Release, checksum verify, `--version`, start daemon, `sb test --shards 2`, `sb doctor`; npm install + CLI help/version; PyPI install/import |

Honesty rule for docs/final report: only claim what actually ran. If macOS hardware is unavailable locally, state "verified on GitHub macOS runner" separately from local macOS hardware. If hosted CI is blocked by an account/spending limit, report exact failing run IDs and what was verified locally instead. Note: standard GitHub-hosted runners are free on public repositories; check Actions spending limit only if billing errors appear.

### 3.2 New live scripts to add

| Script | Purpose |
|---|---|
| `scripts/live-shards-smoke.mjs` | Creates temp workspace with 8 small tests (some sleep/fail), exercises `sb test --shards 4`: pass, JSON/JUnit reports, host unchanged; `sb test` failing case exit 1; timeout case; SIGINT cleanup with process/session checks. |
| `scripts/live-mcp-smoke.mjs` | Starts daemon (or uses env endpoint), launches `sandbox-mcp`/`sb mcp` over stdio with official MCP client, runs all six tools, verifies policy denials and cleanup, prints `LIVE_MCP_SMOKE_OK`. |
| `scripts/live-doctor-smoke.mjs` (or CLI calls) | Checks `sb doctor` human and `--json` output on running daemon and expected failure when stopped. |
| `scripts/bench-shards.mjs` | Benchmarks serial vs `--shards 2/4/8` on a synthetic suite; records wall time and overhead. |
| `scripts/verify-release-assets.mjs` | Given tag/version, downloads assets + checksums from public release, verifies SHA-256, checks versions. Used by post-release smoke. |

Wire these scripts into CI (Phase 4 WP 4.5) once stable.

### 3.3 Windows launcher runbook (must run live)

1. Build current binaries: `go build -o build/sandboxd-windows-amd64.exe ./cmd/sandboxd` and `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o build/sandboxd-linux-amd64 ./cmd/sandboxd`; ensure execute bit in WSL.
2. Start launcher with token, secrets file, audit log, temp paths:
   `./build/sandboxd-windows-amd64.exe serve --listen tcp://127.0.0.1:7522 --token <token> --secrets-file <win path> --audit-log <win path>`
3. Verify daemon log has only the startup line; verify listening port inside WSL.
4. From Windows Node set `SB_ENDPOINT`/`SB_TOKEN`/secret env and run:
   - `node scripts/live-mini-project.mjs`
   - sharded test against a Windows temp workspace via `sb test --shards 2` (TypeScript CLI from Windows Node).
   - MCP smoke using `sandbox-mcp` from Windows Node with `--root <Windows temp dir>` and TCP endpoint (if the MCP smoke script is POSIX-only, use a Windows-compatible wrapper or run the MCP client test through the TS test harness).
5. Run proxy smoke from WSL against the same daemon (`scripts/live-proxy-smoke.py`) to confirm network allow still works.
6. Stop launcher; confirm WSL has no `sandboxd` processes, port is closed, no `/tmp/sandbox-proxy.sock` host artifact, and temp files are removed.
7. Record command outputs and any skipped checks in phase notes.

---

## 4. Security review

### 4.1 Scope and method

- Review every input path from untrusted sources: MCP tool arguments, test target args/env, Action inputs/secrets, downloaded binaries, workspace symlinks, Windows paths.
- Run targeted tests for each finding; fix and re-run affected checks.
- Use `security-review` checklist mental model: injection, path traversal, auth, secret handling, supply chain, DoS bounds, cleanup.

### 4.2 Checklist

**MCP server**

- [ ] Workspace roots: `..`, sibling prefix (`/root/app` vs `/root/application`), symlink inside root → outside, symlink root, nested symlink, missing path.
- [ ] Windows roots: drive letters, UNC paths (`\\wsl.localhost\...`, `\\wsl$\...`), case-insensitive comparison, mapped path check order (host check before WSL mapping).
- [ ] Volume policy: denied without `--allow-volume`; host path under root enforced after realpath; writable volume denied in read-only mode; sandbox path `..` rejected by daemon.
- [ ] Network policy: denied without `--allow-network`; allow list forwarded correctly; raw-socket limitation documented.
- [ ] Read-only mode blocks commit and writable volumes; session remains available for diff/kill.
- [ ] Session ownership: foreign/deleted IDs rejected; commit only owned; repeated kill behavior documented.
- [ ] Token: not in argv of auto-started daemon, not in logs/errors/tool results, redacted from daemon errors.
- [ ] Auto-start: only local endpoints; does not stop externally started daemon; stale/busy port errors clear; no shell invocation (spawn argv).
- [ ] Stdout hygiene: all stdout lines valid MCP frames under errors, progress, and uncaught rejections.
- [ ] Input bounds: code size, env count/size, secrets count, volumes count, timeout/memory/CPU ranges validated by MCP and daemon.
- [ ] Cleanup: EOF/SIGINT/SIGTERM/uncaught error kills owned sandboxes; cleanup timeout bounded; second signal force-exits.

**sb test**

- [ ] Wrapper encoders for every runtime tested with hostile argv (`'; rm -rf /`, `$()`, backticks, newlines, unicode, quotes); verify exact argv received by a child and no extra shell interpretation when `--shell` is off.
- [ ] `--shell` quoting of args/targets prevents host or unintended sandbox command injection beyond the user-chosen command (document that `--shell` runs user-provided command text inside sandbox).
- [ ] Discovery rejects absolute patterns, `..` escapes, and symlinked directories; never follows links outside workspace.
- [ ] Reserved env names cannot be overridden; report paths use atomic write; no host commit path exists in `sb test`.
- [ ] Shard count/limits validation prevents resource abuse surprises; parallel volumes warning present.

**GitHub Action**

- [ ] Inputs validated before use; no shell interpolation of inputs in composite steps; command parsed to argv.
- [ ] Release download uses strict tag/asset validation, HTTPS, SHA256SUMS verification with Node crypto; checksum failure stops before execution; version match check.
- [ ] Token random per job, environment only; not printed; not in process args.
- [ ] Secrets values only from env, JSON file `0600` in `0700` temp dir outside repo, deleted in `finally` and on signals; logs/summary/reports contain no secret values.
- [ ] Fork PR safety: workflow template needs only `contents: read`; no `pull_request_target`; missing secrets fail clearly without exposing values; artifact upload contains only report/log.
- [ ] Cancellation/SIGTERM cleanup: daemon and test child stopped, secrets deleted; idle TTL fallback.
- [ ] Third-party actions pinned; `actionlint` passes; no `eval`.

**Engine/daemon (regression sanity)**

- [ ] Existing isolation tests (proxy smoke, degraded FS, conflict, audit) still pass.
- [ ] Audit log records op/reqId/ok/code only; no secret values.
- [ ] Secret redaction covers stdout/stderr and tool outputs.

### 4.3 Dependency and supply-chain audit

- Commit `sdk/typescript/package-lock.json`; run `npm audit --omit=dev` (or full) and document any unfixable findings.
- Pin MCP SDK and any new runtime dependencies exactly or with tight ranges; review transitive dependencies.
- `go vet ./...`; run `govulncheck ./...` if network/tooling available (record if skipped).
- Python: build sdist/wheel in a clean env; run tests; check `pyproject.toml` dependencies (none expected).
- Check GitHub workflow permissions: top-level `contents: read`; release job only gets `contents: write`; publish jobs get minimal permissions; secrets only in release/publish jobs.
- Secret scanning: ensure no test tokens or real paths committed; add `.gitignore` checks for temp/build artifacts (`build/live`, etc.).

### 4.4 Fuzz/property checks

- Glob matcher: random path/pattern pairs do not crash, reject escapes; discovery always returns sorted unique paths.
- `planShards`: property tests for sizes 0–200 × shards 1–64 (each target once, max count diff ≤ 1).
- Command parser (Action): random quotes/escapes never produce shell execution; unterminated quote errors.
- Wrapper encoders: round-trip property tests for arbitrary argument strings through each runtime encoder (compare child-printed argv JSON).
- JUnit/JSON reporters: control characters/XML special chars always produce valid XML/JSON; failure output truncation bounded.
- MCP schemas: malformed args return clean errors, never crash server.

---

## 5. Reliability, stress, and cleanup

### 5.1 Stress scenarios

| Scenario | Pass condition |
|---|---|
| `sb test --shards 8` × 10 iterations on small suite | All pass; duration stable; no orphan sessions (`/dev/shm` session dirs gone or empty), no worker/helper processes, no host files. |
| `--shards 16` with 32 sleeping tests | Completes close to expected parallel time; memory per shard within limits; no daemon errors. |
| Shard timeout (one sleeping test) | Exit 1, timedOut true, process tree killed, other shards cleaned up. |
| SIGINT during shards | Exit 130, all sandboxes killed, no orphans; second SIGINT immediate exit. |
| MCP client disconnects mid-run | Server kills sandbox, exits 0 within cleanup bound. |
| Daemon auto-start with port in use / stale socket | Clear error with log tail; no half-started daemon left. |
| Action SIGTERM during tests | Daemon + test child stopped, secrets deleted, log available. |
| Repeated MCP run/diff/commit/kill cycles (for example 50) | No session map leaks; daemon session count returns to zero. |
| Windows launcher stop | WSL daemon stops, port closed, no host proxy socket artifact, temp dirs removed. |

### 5.2 Orphan checks

After each live/stress run verify:
- daemon processes and runtime workers gone (`pgrep`/Task Manager/WSL `pgrep`),
- listening port closed or socket removed as expected,
- daemon state directory sessions empty or removed (idle reaper),
- no `/tmp/sandbox-proxy.sock` on host,
- no `sb-action-*` temp directory with secrets remains,
- no test report temp files in workspace (reports written where requested only).

---

## 6. Performance measurement

Add/extend benchmarks and record real numbers in docs (never claim unmeasured speedups):

- `scripts/bench-shards.mjs`:
  - Synthetic Node workspace with files that sleep ~300 ms each (for example 8 files).
  - Run serial (`--shards 1`), `--shards 2/4/8`; report wall time, sum of shard durations, overhead, host CPU count.
  - Expected behavior: shards run concurrently; wall time drops toward the slowest shard as N grows within CPU availability. Record actual results on WSL2 and GitHub `ubuntu-latest`; note machine dependence.
- `scripts/bench-warm.mjs` (existing): re-run to confirm no regression; record warm/cold numbers.
- MCP: measure warm `sandbox_run` tool call latency (in-process client → MCP → daemon) on a warm sandbox; record median/p95 over 20 calls locally.
- Action: measure end-to-end job duration minus test command time on a hosted runner (install + daemon startup + upload); aim for setup overhead under 60 seconds; record actual value.
- Document memory note: total memory is N × per-shard limit; give formula and example.

---

## 7. Version alignment and compatibility

1. Choose release version `1.0.0`.
2. Align all version sources (from Phase 4 WP 4.2):
   - `sdk/typescript/package.json` version + `src/version.ts`
   - `sdk/python/pyproject.toml`
   - daemon version printed by `sandboxd --version` / `PING.version`
   - `docs`/README badges or status line if present
   - Git tag `v1.0.0`
3. Protocol string (`sandbox-engine/1`) stays separate; document compatibility: CLI/MCP check `PING.protocol`; warn/fail on mismatch; Action requires matching CLI/daemon versions.
4. Update README status from "MVP starter" to 1.0 feature summary while keeping the honest "Verified vs not verified" section updated with the actual test matrix.
5. Changelog `CHANGELOG.md`: features, breaking changes (reserved CLI subcommand names `test`, `doctor`, `mcp`), known limitations (proxy-aware network filtering only; degraded FS mode weaker; JUnit shard-level granularity; Action Linux/macOS only; macOS microVM not implemented; Windows requires WSL2).
6. Deprecations/migration: old `sb test` as literal code now needs `sb run -- test`; document. Existing `sb run`/`sb ping` and SDK APIs unchanged.

---

## 8. Documentation final pass

- [ ] Follow every command in README, `docs/testing.md`, `docs/mcp.md`, `docs/github-action.md`, `docs/runner-requirements.md`, `docs/security.md`, `docs/release.md` in a fresh shell/temp directory. Fix anything that fails.
- [ ] Validate all JSON config snippets parse; validate all workflow YAML with actionlint; check relative links with a script.
- [ ] Verify `sb --help`, `sb test --help`, `sb mcp --help`, `sb doctor --help`, `sandbox-mcp --help` match docs.
- [ ] Add example files:
  - `examples/github-workflows/node-sharded-test.yml` (copy-paste workflow)
  - `examples/mcp/` config snippets (Claude Desktop, Cursor, VS Code, Windows)
  - `scripts/live-*.mjs` referenced correctly
- [ ] Update `docs/roadmap-agent-ci.md` and `docs/plan/README.md` statuses: phases done, actual dates/outcomes.
- [ ] Update `.github/workflows/ci.yml` doc tables in README if job names changed.
- [ ] Ensure docs say which results came from GitHub-hosted runners, local WSL2, local Windows, or were not checked.

---

## 9. Release runbook (`v1.0.0`)

### Step 1 — Pre-release freeze and local verification

1. Ensure `main` is clean except planned changes; all uncommitted work is reviewed/committed (only when asked/allowed).
2. Run on Windows and WSL2:
   - `go vet ./...`, `go test ./...`, WSL `go test -race ./...`
   - cross-builds linux/darwin/windows
   - `sdk/typescript`: `npm ci && npm run build && npm test`
   - `sdk/python`: `PYTHONPATH=src python -m unittest discover -s tests -v`
   - live scripts: mini project, proxy smoke, shards smoke, MCP live smoke, doctor, degraded/cgroup/fs/audit smokes as applicable
   - Windows launcher runbook (section 3.3)
3. Confirm all CI jobs on `main` pass. If GitHub shows a billing/spending error on a public repo, check account spending limit and runner type; standard public runners are free. Record failure IDs if blocked.

### Step 2 — Version bump and changelog

1. Set version `1.0.0` in all sources; run `node scripts/check-versions.mjs v1.0.0` locally.
2. Update `CHANGELOG.md` and README status; commit (if authorized).
3. Run release workflow `workflow_dispatch` with version `1.0.0`, `dry-run: true`; inspect assets and checksums; verify `SHA256SUMS` locally (`sha256sum -c`).

### Step 3 — Tag and publish

1. Create annotated tag `v1.0.0` and push (only when user asks to release/publish; this is a production action).
2. Watch release workflow: verify, build binaries, release assets + checksums, npm publish, PyPI publish, post-release smoke.
3. If any job fails: fix, bump patch version and retry; do not reuse/move the tag if assets were published (follow rollback doc).

### Step 4 — Post-release verification

1. On a fresh machine/temp dir: install `sandbox-engine@1.0.0` from npm; verify `sb --version`, `sb mcp --help`, `sb doctor --run` against installed/daemon binary.
2. Verify `pip install sandbox-engine==1.0.0` and import/run mock test.
3. Download each release asset from GitHub Release URL; verify `SHA256SUMS`; run `--version` (and smoke where executable).
4. In a separate public test repo, add workflow using `Migratedboy/Velo-sandbox@v1` (or exact `v1.0.0`), test pass/fail/artifact/summary/cleanup; commit a change to the action matrix? Verify fork PR path if possible.
5. Connect one real MCP client to the published npm package and run the six-tool flow.
6. Tag `v1` (moving major) only after `v1.0.0` smoke passes, or document whether `v1` is supported.
7. Update GitHub Release notes with install snippets and known limitations.

### Step 5 — Announce and archive

- Update README/docs links to released version if needed.
- Mark plan phases complete; archive phase notes in PR descriptions or `docs/plan/` status table.
- Announce with supported platforms, runners, and limitations.

### Rollback plan

- npm: `npm deprecate sandbox-engine@1.0.0 "broken: use 1.0.1"` and publish fix; `npm unpublish` only per registry policy window.
- PyPI: yank release; publish fixed version.
- GitHub Release: mark prerelease / remove bad assets; publish fixed tag; never move already-consumed tags. Action `@v1` updates only to verified releases.
- Docs: revert to previous release notes; post issue with workaround.

---

## 10. Definition of done (v1 exit criteria)

- [ ] All automated checks pass: Go (vet, tests, race on Linux), TS build/tests, Python tests, cross-builds, actionlint.
- [ ] Live checks pass and are recorded: Linux/WSL2 (mini project, proxy, shards, MCP, doctor, cgroup/fs/audit as applicable), macOS CI runner, Windows launcher (mini project, sharding, MCP if applicable, proxy via WSL).
- [ ] Security checklist complete with no open high-severity findings; residual limitations documented (`networkAllow` proxy-aware only, degraded FS weaker, JUnit granularity, Action platform scope).
- [ ] No orphan processes, sockets, temp secret files, or session directories after cleanup tests.
- [ ] Performance numbers measured and documented; no unmeasured speed claims.
- [ ] Versions aligned; protocol compatibility checks work.
- [ ] Docs/example configs validated; links and help text match.
- [ ] Release workflow dry-run verified; real `v1.0.0` published; public post-release smoke passes (npm, PyPI, release assets, Action in separate public repo, MCP client).
- [ ] Rollback instructions documented and tested in dry-run where possible.

---

## 11. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Late discovery of a security gap in MCP/Action | Run security checklist early in Phase 5 and during Phase 2/3; fix and re-test affected suites; block release on high findings. |
| Platform-only failures on Windows/macOS | Keep Windows launcher and macOS CI self-tests in Phase 3/4; run them before tagging; record exact coverage honestly. |
| Release workflow secret/provenance issues | Dry-run first; verify permissions; fallback to token-based publish if OIDC fails; never print secrets. |
| Registry publish partially fails (npm ok, PyPI fail) | Re-run only failed publish job with same version; rollback doc for partial releases; post-release smoke gates announcement. |
| Fork PR abuse or token exposure | Read-only permissions, no repo secrets in PR workflows, ephemeral per-job tokens, checksum-verified downloads, security tests. |
| CI billing/spending limit confusion | Public repos use free standard runners; if an error appears, inspect run ID and account spending limit; do not add paid runners. |
| Docs overstating verification | Follow the honesty rule: label local vs CI vs not checked; test examples in fresh shell. |
| Flaky tests in sharding/MCP stress | Stress loops and deterministic seeds; fix flakes rather than retrying; record real timing. |
| Tag/version mismatch | `check-versions.mjs` gate in release workflow; dry-run; align all version files before tag. |

---

## 12. After v1 (backlog, not part of this plan)

- Per-test JUnit adapters for Node/pytest and more runners.
- Duration-aware sharding and distributed matrix shards (`--shard-index/--shard-total`).
- Additional MCP tools only through a reviewed plan (no bypass of six-tool policy surface in v1).
- MCP resources/prompts, HTTP/SSE transport with local auth, session reattach (`LIST_SESSIONS`/`CANCEL` daemon ops).
- Action Windows/WSL support if hosted runners make it reliable; PR annotations/comments with explicit opt-in permissions.
- macOS microVM backend, zygote/CRIU snapshots, native benchmarks from earlier roadmap.
