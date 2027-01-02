# Degraded filesystem fallback

## What it is

`--allow-degraded-fs` permits a weaker mask-based fallback when Landlock is unavailable, with a warning attached to each run. Default mode fails closed if Landlock is absent.

## What the fallback does

Uses tmpfs/bind masks over known credential directories: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.azure`, cloud config dirs, `.netrc`, `.npmrc`, `.git-credentials`, shell histories.

## What it does NOT do

It does not block arbitrary `.env` files outside the workspace. A warning is attached to each run.

## Testing

`SANDBOX_ENGINE_FORCE_DEGRADED_FS=1` simulates missing Landlock for tests. Without `--allow-degraded-fs`, the same forced-unavailable run fails closed with `SANDBOX_SETUP` (`Landlock LSM is not available`).

## Live smoke

`scripts/live-degraded-smoke.py` verifies the degraded mode and fail-closed mode. See README for usage.