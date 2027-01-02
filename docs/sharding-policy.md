# sb test policy and roots

See also [testing.md](testing.md).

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