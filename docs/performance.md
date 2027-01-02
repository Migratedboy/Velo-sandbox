# Performance measurements

Measured on Windows Node.js client -> `sandboxd` inside WSL2 Ubuntu -> Bash or Node runtime inside namespaces. State dir on tmpfs (`/dev/shm/sandbox-engine-<uid>`). The warm/cold and Node numbers below were measured before live cgroup delegation was available (rlimit/timeout fallback). `durationMs` is daemon-side time from acquire/spawn to process exit; it excludes client IPC and diff computation.

## Bash (30 warm + 10 cold, scripts/bench-warm.mjs)

| Path | Min | Median | p95 | Max | Warm hits |
|------|-----|--------|-----|-----|-----------|
| Warm pool (`echo ok`) | 1.03 ms | 1.88 ms | 3.18 ms | 4.40 ms | 30 / 30 |
| Cold (`echo cold`, new sandbox each) | 16.18 ms | 17.85 ms | 25.07 ms | 25.07 ms | - |

Earlier runs gave warm median 1.53-3.24 ms and cold median 6.11-13.87 ms. WSL2 scheduling and cache state move absolute numbers between runs; the warm median stayed under 5 ms in all measured runs. Putting the state directory on ext4 raised warm median to 5.3 ms, which is why tmpfs is the Linux default.

## Node runtime (v22.14.0 in WSL2, scripts/live-node-smoke.mjs)

- Cold first run: 52.96 ms in the final run (~53-133 ms across runs).
- Warm runs after the first: median 8.15 ms, range 6.57-52.69 ms; 9 of 10 runs hit the pool.
- Raw pre-spawned Node waiting on stdin, measured outside the engine: median 13.2 ms. Node's own program compile/shutdown floor dominates its warm latency; Bash shows the engine overhead best.
- A 200-child fork loop started 200 children and was stopped by the 3 s timeout in the no-cgroup WSL2 fallback (exit 124); no `sleep` processes remained after `kill()`. With live cgroup `pids.max=64`, the loop stopped at 63 children.

## Concurrency stress (scripts/stress-100.mjs, Bash, no cgroup)

100 parallel sandboxes against one workspace: 100/100 succeeded with unique sandbox ids, each returning exact stdout and a single diff for its own file, and the host base file stayed unchanged. Final run: wall time 1.02 s; per-run latency min 16.0 ms, median 215.5 ms, p95 705.9 ms, max 737.4 ms. After parallel `kill()`, the state directory had 0 session folders and 0 idle workers.

## Caveats

- Do not read these numbers as native-Linux or macOS numbers. They were measured under WSL2.
- Native Linux should be equal or faster.
- macOS runtime smoke passes in CI, but no warm/cold latency or stress numbers have been collected on macOS yet.