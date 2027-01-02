# cgroup v2 delegation

## What it is

On Linux, `serve` resolves a writable cgroup v2 parent and creates a leaf cgroup per worker with enforced limits.

## Resolution order

1. `SANDBOX_ENGINE_CGROUP_ROOT` if set.
2. A delegated cgroup root under the user's systemd `app.slice`: `.../user@<uid>.service/app.slice/sandbox-engine-<uid>`. On WSL2 and other systemd hosts, `serve` re-execs once through `systemd-run --user --scope -p Delegate=yes` so the daemon's current cgroup is user-owned and the kernel allows child migration. It enables `cpu`, `memory`, and `pids` in `app.slice` and the delegated root.
3. The daemon's current cgroup directory as a fallback.

## Leaf limits

Each worker gets a fresh leaf `sandbox-engine-<session>-<n>` with:

- `memory.max` (default 512 MiB)
- `memory.swap.max=0`
- `memory.oom.group=1`
- `pids.max` (default 64)
- `cpu.max` (default 1.0 core)
- `cpu.max.burst=quota/2` (50 ms credit at 1 core)

The helper is forked directly into the leaf with `clone3(CLONE_INTO_CGROUP)` (Linux 5.7+), so there is no attach race.

## Fallback

If no writable/delegated parent is available, the run carries a warning in `RunResult.warnings` and falls back to rlimits and wall-clock timeout.

## Override

Set `SANDBOX_ENGINE_CGROUP_ROOT` to point at a delegated directory.