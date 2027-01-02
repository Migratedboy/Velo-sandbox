# Daemon flags and environment

## sandboxd serve

```
sandboxd serve
  --listen ENDPOINT          default: unix:///tmp/sandbox-engine.sock (unix), tcp://127.0.0.1:7522 (Windows launcher)
  --state-dir DIR            Linux default: /dev/shm/sandbox-engine-<uid> (tmpfs), else user cache dir; Windows launcher maps a Windows path to /mnt/<drive>
  --token SECRET             shared auth token (or SANDBOX_ENGINE_TOKEN)
  --warm-pool-size N         default 1; 0 disables
  --max-processes N          default 64, range 1-4096
  --allow-degraded-fs        permit path-mask fallback without Landlock
  --secrets-file FILE        JSON file mapping secret names to values (Unix and Windows/WSL paths)
  --audit-log FILE           Append one JSON audit line per request to this file
  --idle-ttl SECONDS         idle session reaper TTL (default 1800; 0 disables)
```

## Windows serve flags (sandboxd.exe)

- `--wsl-distro NAME` – WSL distro (default: WSL default; env `SANDBOX_ENGINE_WSL_DISTRO`)
- `--wsl-binary PATH` – Linux sandboxd in WSL or Windows path to it
- `--wsl-node PATH` – Linux Node.js binary in WSL or Windows path to it

## Environment

- `SANDBOX_ENGINE_ENDPOINT` – client endpoint default.
- `SANDBOX_ENGINE_TOKEN` – shared token.
- `SANDBOX_ENGINE_CGROUP_ROOT` – override delegated cgroup v2 parent.
- `SANDBOX_DEBUG=1` – helper/seccomp diagnostics on sandbox stderr, returned in `RunResult.stderr`.
- `SANDBOX_ENGINE_FORCE_DEGRADED_FS=1` – test only: treat Landlock as unavailable; still requires `--allow-degraded-fs` or setup fails closed.