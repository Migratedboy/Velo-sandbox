# sb test shard environment

See also [testing.md](testing.md).

## Shard environment variables

Every shard gets:

| Name | Value |
|---|---|
| `SB_SHARD_INDEX` | `"0"` to `"N-1"` |
| `SB_SHARD_TOTAL` | `String(N)` |
| `SB_TEST_TARGETS` | Shard target paths joined by newline |

## Passing targets

1. `--no-targets`: command argv is unchanged.
2. Exact `{targets}` argument: replaced by the shard targets as separate argv entries.
3. Embedded `{targets}` (for example `--files={targets}`): requires `--shell`; replaced with shell-quoted targets.
4. No placeholder: targets are appended to argv.

`--shell` wraps the resolved command in `/bin/sh -c` with every argument shell-quoted. No host shell is used.

## `--no-targets`

Do not replace `{targets}` or append targets. Still sets env vars. Runs the command in every shard. Empty shards are not skipped when `--no-targets` is set.