# Phase 4 — Shared platform work

| Field | Value |
|---|---|
| Duration | 5–6 working days total, spread across phases; parts start before Phase 1 |
| Depends on | Nothing; overlaps Phase 1–3 |
| Unlocks | Clean CLI for `sb test`/`sb mcp`, diagnostics, release artifacts for Phase 3, docs and CI coverage |
| Deliverables | CLI refactor, `sb doctor`, release workflow with checksums, documentation set, CI dogfooding |

---

## 1. Goal

Build the shared pieces that all three integrations depend on, so the CLI, release pipeline, docs, and CI stay consistent:

- One CLI structure for `run`, `ping`, `test`, `mcp`, `doctor`.
- `sb doctor` for local and CI diagnostics.
- A tag-driven release workflow that builds daemon binaries for all platforms, emits checksums, and publishes npm/PyPI packages.
- Complete documentation for CLI, tests, MCP, Action, runner requirements, and security.
- CI that dogfoods the scripts, MCP server, and Action on Linux, macOS, and (where possible) Windows/WSL2.

### Ordering note

Some shared work must land early:

| Work package | When to do it | Why |
|---|---|---|
| 4.1 CLI refactor | Before Phase 1 adds `sb test`; extend for Phase 2 `sb mcp` | Avoid adding more code to the single-file CLI |
| 4.2 `sb doctor` | Skeleton in Phase 1; complete features after Phase 1–3 | Agent/MCP/CI users need a setup check; warm/isolation checks need final features |
| 4.3 Release workflow | Start after Phase 1 binaries exist; finish before Phase 3 switches from `use-local` to release downloads | Action consumes assets + checksums |
| 4.4 Docs | Draft sections per phase; final pass in Phase 5 | Avoid stale docs |
| 4.5 CI dogfooding | Add jobs as features land; complete before Phase 5 | Keeps main green and exercises real paths |

---

## 2. WP 4.1 — CLI refactor

### 2.1 Current state

`sdk/typescript/src/cli.ts` is one file that contains help text, flag parsing for `run` and `ping`, `resolveCode`, dispatch, and error handling. `package.json` exposes `sb` → `dist/cli.js`.

### 2.2 Target layout

```text
sdk/typescript/src/
  cli.ts                 # thin executable entry: #!/usr/bin/env node, calls main()
  cli/
    index.ts             # main(argv): dispatch subcommands, error handling, exit code
    help.ts              # root help and per-command help text
    args.ts              # shared flag parsing helpers (--flag value, --flag=value, --, integers, floats)
    io.ts                # stdout/stderr write helpers, quiet handling
    version.ts           # VERSION constant (single source; checked by release script)
    run.ts               # existing sb run behavior
    ping.ts              # existing sb ping behavior
    test.ts              # Phase 1 sb test adapter
    mcp.ts               # Phase 2 sb mcp adapter
    doctor.ts            # sb doctor
```

### 2.3 Requirements

- Preserve every existing `sb run` and `sb ping` behavior, flag, output format, and exit code. Existing CLI tests (`sdk/typescript/test/cli.test.ts`) must pass without semantic changes; only import/entry wiring updates if needed.
- Subcommands: `run` (and default when first arg is not a known subcommand — keep current behavior), `ping`, `test`, `mcp`, `doctor`, `help`, `version`. Unknown first argument behavior stays compatible (`sb foo` = run code `foo` unless it is an exact reserved subcommand name; document). Wait: existing behavior treats first arg `"run"` as run command, otherwise whole argv as run args. Adding `test`, `mcp`, `doctor`, `ping`, `help`, `version` as reserved words is a tiny behavior change: `sb test` now runs tests instead of running code "test". Document in README/changelog. If someone wants the literal code word, they use `sb run -- test` or `-c test`.
- Shared flag parser:
  - Supports `--flag value` and `--flag=value`.
  - Supports short flags with values (`-w DIR`, `-r NAME`, `-c CODE`, `-f FILE`, `-q`).
  - Supports `--` to stop option parsing.
  - Repeatable flags return arrays.
  - Numeric validators: integer > 0, float > 0, ranges provided by command.
  - Errors: `CliError` with clear message; exit code 2 for CLI/daemon errors (existing behavior).
- Version: single constant in `src/version.ts` exported as `VERSION`; package.json `version` must match. Add `src/version.ts` to release checks (WP 4.3). `sb version`, `sb --version`, `sb -v` print it.
- Help: root help lists `run`, `ping`, `test`, `mcp`, `doctor`; each command has `--help`. Keep help text in `help.ts` tested by snapshot or substring tests.
- Error handling: central `main()` catches `SandboxError` (`sb: CODE: message`), `CliError` (`sb: message`), unknown errors; exit 2. `sb test` keeps its own exit codes (0/1/2/130/143) via a typed result rather than throwing for test failures.
- Stdout/stderr: report modes (`--reporter json|junit`) must write only report data to stdout; logs/warnings to stderr. MCP subcommand must never write logs to stdout (stdio transport).
- Thin `cli.ts`: only shebang + import + `void main()`; build output `dist/cli.js` still has executable shebang and works via `bin` and `node dist/cli.js`.
- Tests: update `sdk/typescript/test/cli.test.ts` for new entry; add `cli-args.test.ts` for shared parser; ensure all existing tests pass.
- No new runtime dependencies.

### 2.4 Acceptance

- [ ] `sb run`, `sb ping`, `sb help`, `sb version` behave as before (tests pass; manual diff of help).
- [ ] `sb test --help`, `sb mcp --help`, `sb doctor --help` are available through the shared dispatcher.
- [ ] `src/cli.ts` is < 15 lines; no help strings or command logic remain in it.
- [ ] `npm run build` and `npm test` pass.

---

## 3. WP 4.2 — `sb doctor`

### 3.1 Purpose

Help developers, agents, and CI find setup problems before running real workloads. It checks the endpoint, daemon, auth, workspace, isolation warnings, and (optionally) sandboxes/runtimes.

### 3.2 CLI contract

```text
sb doctor [options]

Options:
  -w, --workspace DIR       Workspace to check (default: current directory)
  -r, --runtime NAME        Runtime for the probe (default: node)
  --run                     Run a minimal probe in a sandbox (creates and kills a session)
  --all-runtimes            Probe every built-in runtime (implies --run)
  --endpoint URL            unix:///path or tcp://127.0.0.1:port
  --socket PATH             Shortcut for unix:// socket path
  --token TOKEN             Auth token (default: SANDBOX_ENGINE_TOKEN)
  --json                    Print machine-readable result
  -h, --help
```

### 3.3 Checks

| # | Check | When | Pass/warn/fail |
|---|---|---|---|
| 1 | Endpoint resolution | Always | Print resolved endpoint and source (flag/env/default). Missing value → fail. |
| 2 | Daemon reachability + `PING` | Always | Show version, platform, protocol, capabilities. Unreachable → fail with start hint (`sandboxd serve ...`, Windows launcher command). |
| 3 | Auth | Always | `UNAUTHORIZED` → fail with token hint. |
| 4 | Version/protocol check | Always | Warn if CLI version differs from daemon version; fail if protocol string is incompatible. |
| 5 | Workspace check | Always | Directory exists, readable; host path reported; on Windows show mapped daemon path hint when known. Missing/not directory → fail. |
| 6 | Sandbox probe | `--run` or `--all-runtimes` | Run tiny program, print exit code, duration, `warmHit`, warnings; cleanup session. Any daemon isolation warning (degraded FS, cgroup unavailable) shown as warn. Probe failure → fail. |
| 7 | Runtime probes | `--all-runtimes` or `-r` with `--run` | For each runtime in `[node, python, bash, ruby, php, go, rust, java]`, run a hello script; mark available/missing. Missing runtime is a warn (not a fail) unless explicitly requested via `-r` (then fail). Each probe uses its own/continued sandbox and is killed. |

### 3.4 Output

Human mode prints one line per check with tags:

```text
[ok]   endpoint     unix:///tmp/sandbox-engine.sock
[ok]   daemon       sandbox-engine 0.2.0 (linux/amd64, protocol sandbox-engine/1)
[ok]   workspace    /abs/project
[ok]   sdk probe    exit 0 in 12 ms (warmHit=false)
[ok]   runtime node exit 0
[warn] runtime java not installed
```

JSON mode (`--json`) prints:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "endpoint": "unix:///tmp/sandbox-engine.sock",
  "daemon": {"version": "0.2.0", "platform": "linux", "protocol": "sandbox-engine/1", "capabilities": ["..."]},
  "workspace": "/abs/project",
  "checks": [
    {"name": "endpoint", "status": "ok", "message": "..."},
    {"name": "daemon", "status": "ok", "message": "..."}
  ],
  "probes": [
    {"name": "sdk", "status": "ok", "exitCode": 0, "durationMs": 12, "warmHit": false, "warnings": []},
    {"name": "runtime", "runtime": "node", "status": "ok", "exitCode": 0}
  ]
}
```

Exit codes: `0` when `ok` is true (no failed checks), `1` when any required check fails (daemon/workspace/probe), `2` for CLI usage errors. Warnings do not fail the command. Missing runtime in `--all-runtimes` is a warning; missing explicitly requested `-r` runtime is a failure.

### 3.5 Implementation notes

- File: `sdk/typescript/src/cli/doctor.ts`, with testable functions in `src/cli/doctor-core.ts` (probe runner injected for tests).
- Probes use the SDK `Sandbox` with default limits, short timeout (for example 10000 ms), and always `kill()` in `finally`.
- Probe code per runtime:
  - node: `console.log('sb-doctor-ok')`
  - python: `print('sb-doctor-ok')`
  - bash: `printf 'sb-doctor-ok\n'`
  - ruby: `puts 'sb-doctor-ok'`
  - php: `<?php echo "sb-doctor-ok\n";`
  - go: `package main\nimport "fmt"\nfunc main(){fmt.Println("sb-doctor-ok")}`
  - rust: `fn main(){println!("sb-doctor-ok");}`
  - java: `public class Main { public static void main(String[] a){ System.out.println("sb-doctor-ok"); } }`
- Probe success requires exit code 0; check stdout contains marker when present.
- Do not leak token in output; workspace path printed as given/resolved.

### 3.6 Tests

Unit (mock daemon / injected probe):

- Healthy daemon, missing daemon (CONNECTION_ERROR), unauthorized, protocol mismatch (fail), version mismatch (warn).
- Workspace missing/not directory.
- Probe exit 0; probe nonzero; probe warning list from degraded FS; runtime missing warnings; explicit `-r` missing fails.
- JSON schema snapshot; exit codes; cleanup called on probe failure and timeout.

Live:

- `sb doctor` against running daemon passes.
- Stop daemon → fails with start hint.
- `sb doctor --run -w examples/task-cli` passes and leaves no session.
- `sb doctor --all-runtimes` on WSL2 reports installed runtimes and warns on missing ones.

### 3.7 Acceptance

- [ ] Human and JSON outputs match the documented format.
- [ ] Doctor never leaves a sandbox or process behind.
- [ ] Works on Windows launcher with tcp endpoint and Windows workspace path.
- [ ] Docs page `docs/doctor.md` or README section covers checks, exit codes, examples.

---

## 4. WP 4.3 — Release workflow with checksums

### 4.1 Goals

Produce immutable release artifacts that Phase 3's Action and Windows launcher can consume with integrity checks.

### 4.2 Versioning policy

For v1, one version string is used for:
- `sdk/typescript/package.json` `version`
- `sdk/typescript/src/version.ts` `VERSION` (CLI version, source for `sb --version`)
- `sdk/python/pyproject.toml` `version`
- daemon version in `cmd/sandboxd/main.go` (or a single `internal/version` package)
- Git tag `vX.Y.Z`

Protocol compatibility string (`sandbox-engine/1`) is separate and changes only on breaking wire changes.

Add `scripts/check-versions.mjs <tag>` that reads the tag (`vX.Y.Z`), strips `v`, compares all version sources, and fails with a clear mismatch list. Run it in the release workflow before building anything.

Current repository note: existing versions differ (`package.json` 0.1.0, `protocol.Version` 0.2.0). Align them before the first v1 release (Phase 5 runbook). The release workflow should fail until they match.

### 4.3 Workflow

File: `.github/workflows/release.yml`

Triggers:

- `push: tags: ["v*.*.*"]`
- `workflow_dispatch` with `version` input and `dry-run: true|false` (dry run builds and validates without publishing).

Permissions: top-level `contents: read`; each job gets minimal permissions (`contents: write` only for release job, `id-token: write` for provenance/trusted publishing if used).

Jobs:

1. **verify** (ubuntu-latest):
   - checkout, setup Go 1.23+, setup Node 20, setup Python 3.11.
   - `scripts/check-versions.mjs` against tag/input.
   - Run Go tests, vet, TS build/tests, Python tests (same as CI).
   - `actionlint` for workflows/action.
2. **build-binaries** (ubuntu-latest, needs verify):
   - Matrix env:
     - `GOOS=linux GOARCH=amd64` → `sandboxd-linux-amd64`
     - `GOOS=linux GOARCH=arm64` → `sandboxd-linux-arm64`
     - `GOOS=darwin GOARCH=amd64` → `sandboxd-darwin-amd64`
     - `GOOS=darwin GOARCH=arm64` → `sandboxd-darwin-arm64`
     - `GOOS=windows GOARCH=amd64` → `sandboxd-windows-amd64.exe`
   - `CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o <asset> ./cmd/sandboxd` (version embedded via existing mechanism; if version is set at link time, pass `-X` to the version variable).
   - Smoke each runnable binary: `file`, size, `--version` where executable on runner (linux; darwin can check strings or run on macos job).
   - Upload artifacts for release assembly.
3. **build-windows-pair** (optional in build job): ensure Windows launcher naming conventions are covered by README/docs: users download `sandboxd-windows-amd64.exe` and `sandboxd-linux-amd64` side by side (the Linux asset is already produced).
4. **create-release** (ubuntu-latest, needs build-binaries; `permissions: contents: write`):
   - Download all build artifacts into `dist/`.
   - Generate `SHA256SUMS` in `dist/`: sorted file names, format `<sha256>  <asset>`. Include all binaries. Do not include checksums file itself.
   - Create draft or publish release for tag using `gh release create "$TAG" dist/* --title "$TAG" --generate-notes` (or `softprops/action-gh-release` pinned; prefer `gh` CLI already installed on runners). Dry-run mode: upload assets to workflow artifacts only and print checksums, do not publish.
   - Upload `SHA256SUMS` and binaries as release assets. Verify asset list via `gh release view "$TAG" --json assets`.
5. **publish-npm** (ubuntu-latest, needs create-release unless dry-run; `id-token: write` for provenance):
   - `cd sdk/typescript`, `npm ci`, `npm run build`, `npm test`.
   - Set version from tag (already aligned, or run `npm version "$VERSION" --no-git-tag-version` and verify git diff only package version if needed).
   - `npm publish --access public --provenance` using trusted publishing/OIDC or `NODE_AUTH_TOKEN` secret `NPM_TOKEN` if trusted publishing is not configured. Document required secret.
6. **publish-pypi** (ubuntu-latest, needs verify; `id-token: write`):
   - Build sdist + wheel (`python -m build`), check version matches tag (`scripts/check-versions.mjs` already ran).
   - Publish via PyPI trusted publishing (`pypa/gh-action-pypi-publish`) or existing `PYPI_API_TOKEN` secret. Prefer trusted publishing; document fallback.
7. **post-release-smoke** (needs create-release + publish-npm + publish-pypi; ubuntu-latest and macos-latest matrix):
   - Download release assets via public GitHub Release URL (not workflow artifacts), verify `SHA256SUMS` with `sha256sum -c` (Linux) / `shasum -a 256 -c` (macOS).
   - Install npm package at the released version into a temp prefix, run `sb --version`, `sb mcp --help`, `sb doctor --help` (no daemon needed for help).
   - Prepare a tiny Node project, start daemon from downloaded binary on Linux (or macOS), run `sb test --shards 2 -- node --test`, `sb doctor --run`; verify exit 0.
   - Verify `sandboxd --version` equals released version.

Dry-run behavior: workflow_dispatch input `dry-run: true` runs verify, builds, computes checksums, runs local artifact sanity, and prints an asset manifest without creating a release or publishing packages. Useful before a real tag.

### 4.4 Supply chain and safety

- Release job only runs on version tags or manual dispatch from main; tag must match version files.
- Pin third-party actions by full commit SHA in workflows where practical (`actions/checkout`, `setup-go`, `setup-node`, `setup-python`, `upload-artifact`, `download-artifact`, `pypi-publish`). Dependabot or manual updates keep pins fresh.
- No release secrets are exposed to pull_request workflows. `NPM_TOKEN`/`PYPI_API_TOKEN` (if used) are only referenced in tag-push/release jobs.
- `SHA256SUMS` generated from the exact uploaded files; build is deterministic enough (`-trimpath`, no timestamps in filename).
- Release notes list checksums; action verifies independently.

### 4.5 Rollback

- npm: `npm unpublish sandbox-engine@X.Y.Z` only within policy window, or publish a patch `X.Y.Z+1` and deprecate the bad version (`npm deprecate`).
- PyPI: yank the release; publish fixed version.
- GitHub Release: mark as prerelease or delete assets and replace tag with a fixed release; do not force-move tags that users pinned.
- Document steps in `docs/release.md`.

### 4.6 Tests and acceptance

- `workflow_dispatch` dry run produces all assets and `SHA256SUMS`; checksum verification command passes in a temp directory.
- Version mismatch test: temporarily point tag/version mismatch in a branch run of `check-versions.mjs` fails.
- Release job permissions verified (least privilege); no secret values in logs.
- Post-release smoke downloads public assets and npm package and passes on Linux and macOS.
- Release note and rollback steps documented.

---

## 5. WP 4.4 — Documentation

### 5.1 Files and contents

| File | Contents |
|---|---|
| `README.md` | Updated feature list (sharded tests, MCP, Action, doctor), quick start for each, repository layout with new folders, CI description, status/version, links to all docs. |
| `sdk/typescript/README.md` | CLI commands (`sb run`, `sb ping`, `sb test`, `sb mcp`, `sb doctor`), flags, exit codes, reporter formats, MCP bins, Windows notes. |
| `docs/testing.md` | From Phase 1: presets, glob syntax, sharding algorithm, env vars, JSON schema, JUnit granularity, timeouts, limits, examples, troubleshooting. |
| `docs/mcp.md` | From Phase 2: six tools with schemas, policies, auto-start, troubleshooting, client configs (Claude Desktop, Cursor, VS Code, Windows/WSL2). |
| `docs/github-action.md` | From Phase 3: examples, inputs/outputs, secrets guide, runner requirements, troubleshooting, version pinning. |
| `docs/runner-requirements.md` | Linux kernel features (userns, overlayfs, Landlock optional, cgroup v2 optional, tmpfs), tested distros/kernels, GitHub runner image validation notes, macOS requirements, Windows/WSL2 requirements, fail-closed vs degraded mode. |
| `docs/security.md` | Isolation layers summary, trust boundaries, MCP policy model, Action secret/token/supply-chain rules, network allow limitation (proxy-aware clients only; raw sockets bypass), reporting vulnerabilities. |
| `docs/release.md` | Versioning policy, release process, dry-run, post-release smoke, rollback. |
| `scripts/` docs | README pointers for existing smoke scripts and new live tests. |

### 5.2 Rules

- Every command example must be runnable as written (placeholders clearly marked `<version>`, `/abs/path`).
- Docs state what is verified on which platform. Do not claim macOS hardware verification unless it actually ran (CI runner counts as verified; say so).
- JSON snippets validated by a test script (for MCP configs and workflow YAML syntax checked with actionlint).
- No real tokens or personal paths in docs.
- Link check in CI (simple local relative link checker script, no external network required).

---

## 6. WP 4.5 — CI dogfooding

### 6.1 Current CI (`.github/workflows/ci.yml`)

- cross-build all platforms
- Go tests Linux
- Go tests macOS + build
- TS SDK tests (macOS)
- Python SDK tests (macOS)
- macOS live smoke

### 6.2 Target CI additions

| Job | Runner | What it runs |
|---|---|---|
| `go-linux` (existing) | ubuntu-latest | `go test ./...`, `go vet ./...`; add `go test -race ./...` optional if runtime acceptable. |
| `ts-sdk` (move/add Linux) | ubuntu-latest | `cd sdk/typescript && npm ci && npm run build && npm test` (includes testing, CLI, MCP mock tests). Keep macOS or switch to macOS only if platform-specific behavior needs it. |
| `python-sdk` | ubuntu-latest or existing macOS | Keep existing. |
| `live-linux` | ubuntu-latest | Build daemon + SDK; create workspace fixtures; run `scripts/live-smoke.mjs`, `scripts/live-mini-project.mjs`, `scripts/live-proxy-smoke.py`, sharded `sb test` smoke, `sb doctor --run`. Uses Linux Node; no macOS-only setup. |
| `live-linux-action` / `action-selftest` | ubuntu-latest | `uses: ./` with `use-local: true`, workspace `examples/task-cli`, `shards: 2`, `report: junit`, artifact check. |
| `action-selftest-macos` | macos-latest | Same local action flow on macOS (also tests Seatbelt + action helpers on macOS). |
| `mcp-stdio` | ubuntu-latest | `npm test` MCP stdio tests plus optional live daemon MCP smoke script (`scripts/live-mcp-smoke.mjs` from Phase 2/5). |
| `workflow-lint` | ubuntu-latest | `actionlint` on `.github/workflows` and `action.yml`; check MCP config JSON snippets valid; shellcheck helper scripts if any. |
| `macos-smoke` (existing) | macos-latest | Keep; optionally extend with `sb doctor` and `sb test --shards 2` on the prepared workspace. |

Considerations:

- Public repo standard runners are free; avoid unnecessary macOS jobs to keep queue times low, but keep at least one macOS live job for the Seatbelt backend.
- No workflow should depend on release assets in pull_request runs; use local builds and `use-local: true`.
- Cache Go modules/npm via setup actions' built-in cache where available; keep cache keys simple (`go.sum`, `package-lock.json`).
- Add `package-lock.json` for `sdk/typescript` and commit it (check whether one exists; if not, create and use `npm ci` consistently).
- Existing tests must stay green; new jobs should fail loudly with logs; artifact upload only for action self-tests.
- Failure path checks: an integration script runs action helper against a deliberately failing workspace and asserts expected exit/report inside the job (so the job itself passes only when failure behaves correctly).
- Windows live CI: GitHub Windows runners do not provide the same WSL2 setup reliably for hosted jobs; keep Windows verification in local/launcher scripts documented and run manually in Phase 5 (or use a WSL-enabled runner if available later). Do not block CI on it.

### 6.3 Acceptance

- [ ] CI passes with new jobs on a pull request and on `main`.
- [ ] `live-linux` covers mini project, proxy smoke, sharded `sb test`, and `sb doctor`.
- [ ] Action self-tests run on Linux and macOS using local mode.
- [ ] MCP stdio tests run in CI; live MCP smoke runs if script exists.
- [ ] actionlint passes for `action.yml` and all workflows.
- [ ] CI does not require repository secrets for normal push/PR runs.

---

## 7. Work breakdown and schedule

| Work package | Estimate | Can run in parallel with | Done when |
|---|---|---|---|
| 4.1 CLI refactor | 1.5 days | Before Phase 1 | Existing CLI tests pass; new subcommand shell ready. |
| 4.2 `sb doctor` skeleton | 0.5 day | Phase 1 | Ping/workspace checks + tests. |
| 4.2 `sb doctor` complete | 1.5 days | Phase 2/3 | Probes, runtimes, JSON, docs, tests pass. |
| 4.3 Release workflow | 2 days | Phase 2/3 | Dry-run builds assets + SHA256SUMS; real release smoke passes. |
| 4.4 Docs | 1.5 days (spread) | All phases | All docs written, links valid, examples checked. |
| 4.5 CI dogfooding | 1.5 days (spread) | After Phase 1–3 | New CI jobs green on main. |
| Total | 6–7 person-days | | |

---

## 8. Risks and mitigations

| Risk | Mitigation |
|---|---|
| CLI refactor breaks existing `sb run` behavior | Preserve tests, compare help/exit behavior, land refactor before adding commands, small commits. |
| Reserved subcommand name changes `sb test`/`sb doctor` code execution | Document breaking change; users can use `sb run -- test`; mention in changelog; reserved list is small. |
| `sb doctor` false failures in CI due to optional runtimes | Missing runtime in `--all-runtimes` is a warning; explicit `-r` missing fails; sandbox probe only with `--run`. |
| Release workflow publishes with mismatched versions | `check-versions.mjs` gate before build/publish; dry-run mode test. |
| Secrets/PyPI/npm tokens exposed on forks | Tokens only in tag/manual release jobs; PR workflows use no secrets; least permissions. |
| npm provenance/trusted publishing setup issues | Fallback documented token flow; test dry-run and real release in Phase 5; do not block local dev on registry secrets. |
| CI too slow or macOS minutes queue | Move SDK unit tests to Ubuntu; keep one macOS smoke; cache dependencies; only add jobs that cover changed logic. |
| Docs drift from implementation | Each phase updates its doc; Phase 5 final pass checks every example and link. |
| Windows verification missing from CI | Manual Windows launcher verification scripts + Phase 5 sign-off; document coverage limits honestly. |

---

## 9. Handoff

- Phase 3 uses release asset names and `SHA256SUMS` format from WP 4.3 exactly.
- Phase 5 executes the release runbook using `docs/release.md`, runs the new CI jobs, and signs off docs.
- After v1, keep the shared CLI/args modules and release workflow version-check gate as mandatory for new subcommands and releases.
