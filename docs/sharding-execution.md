# sb test execution and cleanup

See also [testing.md](testing.md).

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

## Exit codes

| Code | Meaning |
|---|---|
| `0` | All shards exited 0. |
| `1` | At least one shard failed its command or timed out. |
| `2` | CLI validation, discovery, daemon, setup, or reporter write error. |
| `130` / `143` | Cancelled by SIGINT / SIGTERM after cleanup. |