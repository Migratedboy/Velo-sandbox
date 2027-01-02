# macOS backend

## Overview

The macOS backend uses `sandbox-exec` Seatbelt profile with a writable APFS clone (`cp -cR`, fallback `cp -R`) and the same snapshot diff/commit/warm-pool logic as Linux.

## Requirements

- `/usr/bin/sandbox-exec` must exist.
- Workspace clone uses `cp -cR` (APFS copy-on-write) and falls back to `cp -R`.

## Build targets

Compiles for `darwin/arm64` and `darwin/amd64`.

## Limitations

- `sandbox-exec` is deprecated.
- RAM and CPU caps are not hard-enforced. Every macOS run returns a warning saying so.
- The Seatbelt profile allowlists reads/exec for system/runtime paths plus the cloned workspace and scratch, denies network, and restricts writes to the clone/scratch.
- macOS volume note: volumes are linked into the work clone at `sandboxPath` (symlink), so code reads and writes them at `sandboxPath` just like on Linux. The Seatbelt profile also allowlists `hostPath` for the case where the sandbox resolves the link. `readOnly` controls write access.

## Network on macOS

Enforced by Seatbelt. Seatbelt only accepts `*` or `localhost` as the host. Loopback IPs are normalized to `localhost`. Other hosts/IPs are ignored with a warning. See [network-allow.md](network-allow.md).

## Verification

Exercised on real macOS hardware (GitHub Actions `macos-latest`, arm64): Go tests, `go vet`, TypeScript and Python SDK tests, and `scripts/live-macos-smoke.mjs` all pass there. The smoke covers Bash, Python, and Node runs, piped stdio, network blocking, host-secret blocking, timeout, commit, rollback, plus volumes, secrets, streaming, and networkAllow.