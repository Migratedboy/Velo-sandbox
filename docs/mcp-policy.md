# MCP policy flags and path checks

See also [mcp.md](mcp.md).

## Policy flags

| Flag | Effect |
|---|---|
| `--root DIR` | Allowed workspace and volume root. Repeatable. Defaults to the current directory. Roots are resolved with realpath. |
| `--read-only` | Blocks `sandbox_commit` and writable volume mounts. `sandbox_run` (writes in the overlay) and `sandbox_kill` still work. |
| `--allow-network` | Allows `networkAllow` entries in `sandbox_run`. Without it, `networkAllow` returns `POLICY_DENIED`. |
| `--allow-volume` | Allows `volumes` in `sandbox_run`. Without it, `volumes` returns `POLICY_DENIED`. |
| `--auto-start` | Starts a local `sandboxd` when the endpoint is unreachable. Never used for non-local endpoints. |
| `--auto-start-idle-ttl SEC` | Idle TTL for the self-started daemon. Default `600`. |
| `--daemon-bin PATH` | Daemon binary for auto-start. Default `SANDBOX_ENGINE_DAEMON`, then `sandboxd` (`sandboxd.exe` on Windows). |
| `--endpoint URL` | `unix:///path` or `tcp://127.0.0.1:port`. |
| `--socket PATH` | Shortcut for `unix://PATH`. |
| `--token TOKEN` | Auth token. Default `SANDBOX_ENGINE_TOKEN`; prefer the environment variable. |
| `--max-result-bytes N` | Per-call JSON result bound. Default `1048576`, range `65536..16777216`. |
| `--progress-interval-ms N` | Minimum interval between progress notifications. Default `100`, range `0..5000`. |

## Path checks

Path checks resolve the path, follow symlinks with `realpath`, require a directory, and compare with `path.relative` using platform rules. Paths outside a root, `..` escapes, and symlinks that point outside a root are rejected. The root itself is allowed. Only after policy checks does the SDK apply Windows-to-WSL path mapping.

## Warnings

- **Writable volume warning:** a writable volume lets sandboxed code modify host files under an allowed root. Point `--root` at a narrow project directory. Read-only volumes are allowed in `--read-only` mode; writable volumes are not.
- **Token warning:** `--token` can be visible in process lists. Prefer `SANDBOX_ENGINE_TOKEN`. Tokens are never passed on the auto-start argv; they go to the child environment only, and tokens are redacted from tool errors.
- **Secrets:** only secret names are accepted from MCP clients. The daemon injects values and redacts them. Missing names are skipped by the daemon.
- **Residual risk:** a local process could swap a symlink between the policy check and the daemon mount (time-of-check to time-of-use). This local-process race is outside the v1 threat model.
- **Dynamic roots:** MCP `roots/list` is not supported in v1. Agents must use paths under the startup `--root` flags.