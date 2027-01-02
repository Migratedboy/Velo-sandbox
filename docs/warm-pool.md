# Pre-warmed process pool

## What it is

After a run, the engine prepares one idle runtime worker for the same runtime, working directory, and limits. Idle workers are already started and blocked on stdin (`read(2)`), so they use no CPU. A request that finds one reports `warmHit: true`.

## Scope

Workers are per sandbox, runtime, cwd, and limit tuple. They are single-use. After a run, the pool prepares a new worker asynchronously. The first run is always cold.

## Behavior

- A request that arrives before replenishment finishes gets a fresh worker (`warmHit: false`).
- With the default `--warm-pool-size 1`, leave a short gap between runs (about 150-350 ms depending on runtime) to hit the pool.
- Idle workers are not SIGSTOPed. Measurements showed SIGSTOP/SIGCONT added ~0.4 ms and no benefit.

## Limits

- `--warm-pool-size N` – default 1; 0 disables.
- This is not a true fork-from-one-zygote or CRIU snapshot. That is follow-up work.

## Tuning

If you need explicit freezer semantics, add a pause flag in `pool.fill`/`runWarmWorker`. See `internal/engine/pool.go`.