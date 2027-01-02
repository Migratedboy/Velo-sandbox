# Idle session reaper

## What it is

Each engine reaps idle sessions after `--idle-ttl` seconds (default 1800; 0 disables the reaper). Stale session directories older than 24 hours are also removed at daemon startup.

## Flags

- `--idle-ttl SECONDS` – idle session reaper TTL. Default 1800. Set 0 to disable.

## Behavior

- `commit` and `kill` end a session immediately.
- The reaper runs in the background and cleans up idle sessions.