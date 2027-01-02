# Windows path (WSL2)

## Overview

`sandboxd.exe serve` launches and supervises the Linux daemon inside WSL2. It finds a sibling `sandboxd-linux-<arch>` binary (or `--wsl-binary`), finds or installs a real Linux Node.js for the Node runtime, passes the token through `WSLENV`, maps a Windows `--state-dir` to `/mnt/<drive>`, and exposes the daemon on `tcp://127.0.0.1:7522` through WSL2 localhost forwarding.

## Launcher flags (sandboxd.exe)

- `--wsl-distro NAME` – WSL distro (default: WSL default; env `SANDBOX_ENGINE_WSL_DISTRO`).
- `--wsl-binary PATH` – Linux sandboxd in WSL or Windows path to it (default: sibling `sandboxd-linux-<arch>`, else `sandboxd` in WSL PATH; env `SANDBOX_ENGINE_WSL_BINARY`).
- `--wsl-node PATH` – Linux Node.js binary in WSL or Windows path to it (default: auto-find a Linux node, else install Node.js 22.15.0 once; env `SANDBOX_ENGINE_WSL_NODE`).

## Node runtime discovery

The launcher finds a real Linux `node` binary in WSL before it starts the daemon. It checks common locations (`~/.local/node/bin`, `~/.local/bin`, nvm, fnm, volta, mise, asdf, nodenv, `/usr/bin`, `/usr/local/bin`, and the WSL `PATH`) and rejects Windows `node.exe` and symlinks that resolve under `/mnt`. If none exists, it downloads Node.js 22.15.0 for the WSL architecture from nodejs.org, verifies the SHA-256 checksum, and installs it once at `~/.local/share/sandbox-engine/node`. Use `--wsl-node PATH` (or `SANDBOX_ENGINE_WSL_NODE`) to pick a specific Linux binary. If the download fails, the daemon still starts for Bash and Python and prints a warning.

## SDK path mapping (Windows)

- `D:\proj\app` maps to `/mnt/d/proj/app`.
- `\\wsl.localhost\Ubuntu\...` maps to `/...`.
- A WSL path passed from Windows (e.g. `/home/me/proj`) is left unchanged.

## Endpoint defaults

- Windows SDK defaults to `tcp://127.0.0.1:7522`.
- Linux/macOS default to `unix:///tmp/sandbox-engine.sock`.

## Notes

- The sandbox itself runs in WSL2. Native Windows kernel isolation is not implemented.
- `sandboxd.exe serve` is a Windows launcher only.<|end|><|start|><|start|>write_file to=assistant<|channel|>analysis<|message|>{"file":"docs\\windows-wsl.md","message":"Created file successfully."}