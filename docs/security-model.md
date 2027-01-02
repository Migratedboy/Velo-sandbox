# Security model and known limitations

## Not a VM boundary

A kernel bug could escape namespaces/Landlock/seccomp. For targeted, high-risk code, use a microVM backend. The macOS path has a microVM fallback on the roadmap; it is not in this starter.

## macOS Seatbelt is weaker

`sandbox-exec` is deprecated. The profile allowlists reads/exec for system/runtime paths plus the cloned workspace and scratch, denies network, and restricts writes to the clone/scratch. RAM and CPU caps are not hard-enforced; every macOS run returns a warning saying so. Tune the SBPL profile further before use on hostile code.

## cgroup attach needs Linux 5.7+

Helpers use `clone3(CLONE_INTO_CGROUP)`. If a cgroup leaf is active on an older kernel, helper start fails instead of falling back. On systems without systemd user delegation or a writable cgroup parent, cgroup limits degrade to rlimits and timeout with a warning. `SANDBOX_ENGINE_CGROUP_ROOT` can point at a delegated directory.

## Warm pool scope

Workers are per sandbox, runtime, cwd, and limit tuple. They are single-use. See [warm-pool.md](warm-pool.md).

## Idle workers are not SIGSTOPed

Measurements showed SIGSTOP/SIGCONT added ~0.4 ms and no benefit. Workers are already initialized and blocked in `read(2)` on stdin, so they consume no CPU.

## Diff/commit scope

Supported entries: regular files (text or base64 binary, bounded), symlinks, permission modes (`0777` bits), and directories. Overlayfs whiteouts and opaque directories are handled. Setuid, setgid, and sticky bits are stripped; ownership, groups, ACLs, xattrs, timestamps, and submodules are not preserved. FIFOs, sockets, and device nodes are ignored. Commit refuses absolute symlink targets, targets that escape the workspace, symlinked parent paths, path traversal, and non-regular sources. Host changes during a sandbox are not locked; commit can fail partway on conflicts.

## No total disk quota without cgroup

On Linux, the default state directory is tmpfs (`/dev/shm`). Large writes use RAM. `RLIMIT_FSIZE` caps one file at 256 MiB, and scratch has a 64 MiB tmpfs, but repeated file creation is not capped by size when cgroup memory accounting is unavailable. For big projects or untrusted heavy writes, use `--state-dir` on disk and delegate cgroups.

## Landlock fallback is weaker

See [degraded-fs.md](degraded-fs.md). It does not block arbitrary `.env` files outside the workspace.

## No overlayfs fallback on Linux

If `mount -t overlay` fails inside the user namespace (old kernel, unusual lower filesystem), the run returns `SANDBOX_SETUP`.

## macOS warnings are always present

The Seatbelt warning is intentional so callers do not mistake the backend for a hard memory/CPU boundary.

## Idle session reaper

Each engine reaps idle sessions after `--idle-ttl` seconds (default 1800; 0 disables). Stale session directories older than 24 hours are also removed at daemon startup. `commit` and `kill` end a session immediately.

## Unix socket default

`/tmp/sandbox-engine.sock` with mode `0600`. On multi-user machines, pass `--listen unix:///run/user/<uid>/sandbox-engine.sock` and `socketPath` in the SDK.

## TCP requires care

The daemon only binds loopback. Use `--token` for TCP, especially in WSL2. The token is sent as plaintext inside the local framed JSON; loopback/WSL2 forwarding is local-only but not a substitute for mTLS on shared hosts.

## Fallback process cap is coarse

Without delegated cgroup v2, `RLIMIT_NPROC` counts every task of the host UID. The engine sets it to `host task count + maxProcesses * 64 + 256` so parallel sandboxes do not block each other. A fork loop can start more children before the wall-clock timeout and PID-namespace teardown stop it. Strict per-sandbox caps (`pids.max=64`) need cgroup v2.