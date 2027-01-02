# Linux isolation

This document describes the isolation layers applied to every Linux sandbox. See also [security-model.md](security-model.md) and [degraded-fs.md](degraded-fs.md).

## Namespaces

The helper process runs in these namespaces, created through Go `SysProcAttr`:

- **User** – maps container UID/GID 0 to the daemon's host UID/GID. No real root. `setgroups` disabled.
- **Mount** – private mounts. Overlay workspace, 64 MiB tmpfs scratch, fresh `/proc` for the new PID namespace. `nosuid`/`nodev`; scratch is also `noexec`.
- **PID** – the helper is PID 1 and supervises the runtime child. When PID 1 exits, the kernel kills every process in the namespace.
- **Network** – loopback-only namespace. With `networkAllow`, a per-sandbox host filtering proxy socket is bind-mounted at `/tmp/sandbox-proxy.sock`, and an in-sandbox bridge listens on `127.0.0.1:8118`.
- **IPC / UTS** – isolated SysV/POSIX IPC and hostname (`sandbox`).

## Landlock LSM

Filesystem allowlist. Read+execute: `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`, `/proc`, `/sys`, and the runtime prefix (for example an NVM Node install). Read+write: overlay workspace and scratch. Read/write files under `/dev`. `/tmp` is a private tmpfs with execute-only traversal plus access to `/tmp/sandbox-proxy.sock`. Everything else is denied, including `$HOME`, `~/.ssh`, `~/.aws`, and `.env` files outside the workspace.

## seccomp-BPF

- Allows `socket(2)` only for `AF_UNIX` unless `networkAllow` is set (then `AF_INET`/`AF_INET6` are also allowed); returns `EPERM` for other domains.
- Allows local socket operations (`connect`, `bind`, `listen`, `accept*`, `send*`, `recv*`, `setsockopt`, `getsockopt`, `shutdown`) so runtimes such as Node.js can use piped stdio and Unix sockets.
- Returns `EPERM` for mount/namespace changes, `ptrace`, `process_vm_*`, `kcmp`, `bpf`, `perf_event_open`, `userfaultfd`, `keyctl`/`add_key`/`request_key`, module/kexec/reboot/swap/time changes, `open_by_handle_at`, the new mount API, `io_uring_*`, `pidfd_getfd`, and `mknod`/`mknodat` (`ioperm`/`iopl` on amd64).
- Non-native syscall ABIs are killed.

## rlimits

- `RLIMIT_CORE=0`
- `RLIMIT_NOFILE=256`
- `RLIMIT_FSIZE=256 MiB`
- `RLIMIT_CPU≈timeout+1s`
- `RLIMIT_NPROC=host task count + maxProcesses × 64 + 256` (shared per-UID fallback budget; the strict per-sandbox cap is cgroup `pids.max`).

## cgroup v2

See [cgroups.md](cgroups.md). When delegated: `memory.max=512 MiB` default, `memory.swap.max=0`, `memory.oom.group=1`, `pids.max=64` default, `cpu.max=1.0 core` default, `cpu.max.burst=quota/2`.

## Clean environment

The runtime gets only `PATH` (runtime directory plus system paths), `HOME` (overlay workspace), `TMPDIR`/`TMP`/`TEMP` (scratch tmpfs), `LANG`, `LC_ALL`, `TERM=dumb`, and `SANDBOXED=1`. When `networkAllow` is set, proxy environment variables are added. Host environment variables (API keys, cloud credentials) do not enter the sandbox.