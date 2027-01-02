# Host-conflict detection

## What it is

Detects host workspace changes during a sandbox and returns `CONFLICT`.

## When it triggers

If the host workspace changes while a sandbox is active, a subsequent diff or commit can detect the conflict. The daemon returns error code `CONFLICT`.

## SDK handling

Errors reject with `SandboxError` with `err.code === "CONFLICT"`. See the SDK READMEs for error code lists.