# `sb test` — parallel test sharding

`sb test` runs a test command inside one or more sandboxes. With `--shards N` it splits discovered test files across N parallel sandboxes. Tests never commit changes; all writes stay in sandbox overlays and are discarded.

## Quick start

```bash
sb test -w examples/task-cli -- node --test
sb test -w . --shards 4 -- node --test
sb test -w . --files "tests/test_*.py" -- pytest {targets}
sb test -w . --shards 4 --reporter json --output sb-report.json -- node --test
sb test -w . --shards 4 --reporter junit --output junit.xml -- node --test
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `-w, --workspace DIR` | current directory | Host workspace. Translated on Windows by the SDK. Must resolve under an allowed root. |
| `--root DIR` | derived from inputs | Repeatable allowed root for the workspace and volume host paths. Resolved with `realpath`. Defaults to roots derived from the workspace and volume hosts when omitted. |
| `--read-only` | off | Block writable volume mounts. |
| `--allow-volume` | off | Allow `--volume` mounts. Host paths must be under an allowed root. |
| `--allow-network` | off | Allow `--network-allow` entries. |
| `-r, --runtime NAME` | `node` | Runtime for the wrapper program. All built-in runtimes are supported. |
| `--cwd DIR` | `.` | Working directory inside the workspace. |
| `--shards N` | `1` | Shard count, 1–64, or `auto`. `auto` picks from CPU and memory. |
| `--max-parallel N` | shard count | Cap concurrent shard runs. |
| `--files GLOB` | preset | Repeatable target glob. Replaces the runtime preset. |
| `--no-targets` | off | Do not replace `{targets}` or append targets. Still sets env vars. Runs the command in every shard. |
| `--shell` | off | Run the command through `/bin/sh -c` with shell-quoted args and targets. |
| `--fail-fast` | off | On first failed shard, kill running shards and mark pending shards cancelled. |
| `--retry N` | `0` | Re-run failed shards up to N times. |
| `--only-failed FILE` | none | Run only shards marked failed in a prior JSON report. Cannot be combined with `--files` or `--no-targets`. |
| `--timeout-ms N` | `30000` | Per-shard timeout, 10–120000. |
| `--memory-mib N` | daemon default | Per-shard memory cap. |
| `--cpu N` | daemon default | Per-shard CPU cap. |
| `--env KEY=VALUE` | none | Repeatable extra env var for every shard. Reserved shard vars cannot be set. |
| `--volume HOST:SANDBOX[:ro]` | none | Repeatable volume mount; `:ro` makes it read-only. |
| `--secret NAME` | none | Repeatable secret name injected into every shard. |
| `--network-allow HOST[:PORT]` | none | Repeatable allow-list entry. Empty means deny all. |
| `--reporter text\|json\|junit` | `text` | Report format. |
| `--output FILE` | stdout | Write the report atomically to a file. |
| `--summary-json FILE` | none | Also write the JSON report to this file. |
| `--plan-json FILE` | none | Write the shard plan as JSON. |
| `--dry-run` | off | Print the shard plan and exit without running. |
| `-q, --quiet` | off | Hide summary and warning lines. |
| `--endpoint`, `--socket`, `--token` | env/default | Same as `sb run`. |
| `-h, --help` | | Show help. |

Options are parsed until `--` or the first non-option argument. Use `--` before commands that have their own flags. `--commit` is rejected because tests never commit.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | All shards exited 0. |
| `1` | At least one shard failed its command or timed out. |
| `2` | CLI validation, discovery, daemon, setup, or reporter write error. |
| `130` / `143` | Cancelled by SIGINT / SIGTERM after cleanup. |

## Target discovery

Presets use the workspace root, not `--cwd`:

| Runtime | Patterns | Default excludes |
|---|---|---|
| `node` (and aliases `nodejs`, `node20`, `node22`, `node24`) | `**/*.test.{js,mjs,cjs}`, `**/*.spec.{js,mjs,cjs}` | `node_modules`, `.git`, `dist`, `build`, `coverage` |
| `python` (and `python3`, `python312`, `python313`, `python314`) | `**/test_*.py`, `**/*_test.py` | `.git`, `.venv`, `venv`, `__pycache__`, `.tox`, `node_modules` |

Other runtimes have no preset. Pass `--files GLOB` or use `--no-targets`. `--files` replaces the preset and can be repeated. Paths must be relative and must not contain `..`. Symlinked directories are not followed. Results are deduplicated and sorted in byte order.

### Glob syntax

Supported: `*` (any characters except `/`), `**` (zero or more directories), `?` (one character except `/`), `{a,b}` alternatives without nesting, and literal paths. `[]` classes, extglobs, and brace ranges are treated as literal text.

If no targets match, the command exits 2 with `NO_TEST_TARGETS`.

## Sharding

Targets are sorted, then target at index `i` goes to shard `i % N`. Empty shards are skipped unless `--no-targets` is set.

Example with 10 targets and `--shards 4`:

| Shard | Targets (indexes) |
|---|---|
| 0 | 0, 4, 8 |
| 1 | 1, 5, 9 |
| 2 | 2, 6 |
| 3 | 3, 7 |

### Shard environment

Every shard gets:

| Name | Value |
|---|---|
| `SB_SHARD_INDEX` | `"0"` to `"N-1"` |
| `SB_SHARD_TOTAL` | `String(N)` |
| `SB_TEST_TARGETS` | Shard target paths joined by newline |

### Passing targets

1. `--no-targets`: command argv is unchanged.
2. Exact `{targets}` argument: replaced by the shard targets as separate argv entries.
3. Embedded `{targets}` (for example `--files={targets}`): requires `--shell`; replaced with shell-quoted targets.
4. No placeholder: targets are appended to argv.

`--shell` wraps the resolved command in `/bin/sh -c` with every argument shell-quoted. No host shell is used.

## Execution and cleanup

- One sandbox per shard. Each shard uses the existing SDK and the runtime command wrapper.
- Commands run with inherited stdio. Text mode streams output with `[shard i/N] ` prefixes when there are multiple shards.
- JSON and JUnit modes buffer output and write only the report to stdout.
- Per-shard timeouts use `--timeout-ms` (default 30000).
- `--fail-fast` aborts running shards and marks pending shards cancelled.
- A daemon or setup error cancels other shards and exits 2. JSON and JUnit modes print the error on stderr.
- Truncated shard output keeps `truncated: true` and prints a warning.
- `--retry N` retries failed shards.
- `--only-failed FILE` reads a prior report JSON and runs only targets from failed shards.
- `SIGINT` / `SIGTERM` abort active shards, kill every sandbox, write a report when possible, and exit 130/143. A second signal forces exit.
- Every sandbox is killed in `finally`. Host files never change. Writable volumes are the exception and print a parallel-race warning.

Each shard gets its own limits, so total use can be N times the per-shard limits. Lower `--memory-mib` or `--cpu` per shard, or cap `--max-parallel`.

## Reports

JSON reports use schema version 1:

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

`shardResults` has one entry per shard index, including skipped empty shards. Failed shards include `error: { code, message }`. `resolvedCommand` is the argv after target substitution and shell quoting.

### Text

Text mode streams child output and prints a summary:

```text
[sb test] 4 shards: 3 passed, 1 failed in 1840 ms
[sb test] shard 2/4 failed (exit 1): test/b.test.js
```

### JUnit

JUnit v1 reports shard-level results: one `<testsuite>` and one `<testcase>` per shard. Per-test adapters are planned after v1. XML escapes `& < > " '` and strips invalid control characters. Failure text is capped at 64 KiB with a truncation marker.

## Policy and roots

`sb test` reuses the MCP policy checks. Roots are resolved with `realpath` and containment is checked after symlink resolution.

- `--root DIR` (repeatable) sets the allowed roots. When omitted, roots are derived from the workspace and volume host paths so existing runs keep working.
- The workspace must resolve to a directory under an allowed root. A path outside the roots returns `POLICY_DENIED`.
- `--volume` requires `--allow-volume`. Each volume host path must resolve to a directory under an allowed root. The sandbox path must be relative and must not contain `..` or be the workspace root (`.`).
- Writable volumes are rejected when `--read-only` is set. Read-only volumes (`:ro`) are still allowed.
- `--network-allow` requires `--allow-network`. Each entry must be a non-empty string of at most 255 characters.
- `--read-only` blocks writable volume mounts. It does not block sandbox writes in the overlay or `sandbox_kill`.

Denials use the `POLICY_DENIED` and `INVALID_REQUEST` codes and are printed as `sb test: <code>: <message>`.

## Windows notes

Use the Windows/WSL2 daemon. Workspace and volume host paths are mapped by the SDK. Target paths are POSIX-style relative paths for the Linux sandbox. Case-sensitive matching is used by default; Windows filesystems can be case-insensitive. From Git Bash with WSL-style paths, prefix `MSYS_NO_PATHCONV=1` or use Windows drive paths.

Go, Rust, and Java wrappers compile inside the sandbox; the first run can be slow. Raise `--timeout-ms` if needed.
