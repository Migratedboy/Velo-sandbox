# Volumes

## What they are

Volumes mount host directories into the sandbox per run. Each entry has:

- `hostPath` – host directory.
- `sandboxPath` – relative path inside the workspace (must be relative).
- `readOnly` – controls write access.

## Linux

On Linux the host path is bind-mounted at `sandboxPath` inside the workspace.

## macOS

On macOS the host directory is linked at `sandboxPath` (symlink) and the host path is also allowlisted in the Seatbelt profile. `readOnly` controls write access.

## SDK usage

```ts
const sb = new Sandbox({
  workspace: "/path/to/project",
  volumes: [{ hostPath: "/host/dir", sandboxPath: "vol", readOnly: false }],
});
```

See the SDK READMEs for full option details.