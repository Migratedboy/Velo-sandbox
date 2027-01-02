# sb test options

See also [testing.md](testing.md).

| Option | Default | Meaning |
|---|---|---|
| `-w, --workspace DIR` | current directory | Host workspace. Translated on Windows by the SDK. Must resolve under an allowed root. |
| `--root DIR` | derived from inputs | Repeatable allowed root for the workspace and volume host paths. Resolved with `realpath`. Defaults to roots derived from the workspace and volume hosts when omitted. |
| `--read-only` | off | Block writable volume mounts. |
| `--allow-volume` | off | Allow `--volume` mounts. Host paths must be under an allowed root. |
| `--allow-network` | off | Allow `--network-allow` entries. |
| `-r, --runtime NAME` | `node` | Runtime for the wrapper program. All built-in runtimes are supported. |
| `--cwd DIR` | `.` | Working directory inside the workspace. |
| `--shards N` | `1` | Shard count, 1-64, or `auto`. `auto` picks from CPU and memory. |
| `--max-parallel N` | shard count | Cap concurrent shard runs. |
| `--files GLOB` | preset | Repeatable target glob. Replaces the runtime preset. |
| `--no-targets` | off | Do not replace `{targets}` or append targets. Still sets env vars. Runs the command in every shard. |
| `--shell` | off | Run the command through `/bin/sh -c` with shell-quoted args and targets. |
| `--fail-fast` | off | On first failed shard, kill running shards and mark pending shards cancelled. |
| `--retry N` | `0` | Re-run failed shards up to N times. |
| `--only-failed FILE` | none | Run only shards marked failed in a prior JSON report. Cannot be combined with `--files` or `--no-targets`. |
| `--timeout-ms N` | `30000` | Per-shard timeout, 10-120000. |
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