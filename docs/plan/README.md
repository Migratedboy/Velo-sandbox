# Implementation plan: six phases

This folder turns the [agent and CI integrations roadmap](../roadmap-agent-ci.md) into six execution-ready phase plans. Each phase plan covers the goal, starting point, exact interfaces, file layout, step-by-step tasks, tests, acceptance gates, risks, and handoff.

| Phase | Plan document | Main outcome | Main dependency |
|---|---|---|---|
| 1 | [Phase 1 — `sb test` and parallel sharding](phase-1-test-sharding.md) | `sb test --shards N` with discovery, parallel sandboxes, env vars, text/JSON/JUnit reports, timeouts, and signal cleanup | None |
| 2 | [Phase 2 — MCP server](phase-2-mcp-server.md) | Stdio MCP server (`sandbox-mcp` and `sb mcp`) with six tools, code/command modes, cancellation, per-sandbox queues, policies, runtime discovery, auto-start, cleanup, and client configs | Phase 1 CLI shell, wrapper generator, and shared CLI refactor |
| 3 | [Phase 3 — GitHub Action](phase-3-github-action.md) | Composite `action.yml`, release download with checksums, per-job daemon lifecycle, sharded test run, artifact and summary, fork safety | Phase 1 (`sb test`), Phase 4 release assets (or local-build mode) |
| 4 | [Phase 4 — Shared work](phase-4-shared-work.md) | CLI refactor, `sb doctor`, release workflow with checksums, docs, CI dogfooding | Runs alongside phases 1–3 |
| 5 | [Phase 5 — Hardening and v1 release](phase-5-hardening-release.md) | Cross-platform verification, security review, stress and performance checks, version alignment, docs final pass, `v1.0.0` | Phases 1–4 |
| 6 | [Phase 6 — Security posture and defense-in-depth](phase-6-security-defense-in-depth.md) | Threat model, optional microVM/VM backends, degraded-mode improvements, escape-test matrix | Phases 1–5 |

## Execution order

The phases overlap in a few places. Use this order for the least rework:

1. **Start Phase 4 work packages 4.1 (CLI refactor) and 4.2 (`sb doctor` skeleton) first.** Phase 1 adds `sb test` and Phase 2 adds `sb mcp` as subcommands in the new CLI structure.
2. **Build Phase 1 (`sb test --shards N`).** This gives the test runner that Phase 3 runs in CI and that Phase 2 can mention in docs.
3. **Build Phase 2 (MCP server).** It uses the TypeScript SDK and the CLI subcommand shell. It does not depend on Phase 3.
4. **Build Phase 3 (GitHub Action).** Start with `use-local: true` mode while Phase 4 release assets are still in progress. Switch the default download path to real release assets and checksums when Phase 4 work package 4.3 lands.
5. **Finish Phase 4 (release workflow, full `sb doctor`, docs, CI dogfooding).**
6. **Run Phase 5 (hardening, full matrix, release).**

The five phase documents are independent enough to assign to different people, except for the shared file boundaries listed in each document. The phase index and task IDs are stable references for issues and pull requests.

## Key decisions already made

- `sb test` needs **no daemon protocol change**. Every shard is a normal SDK session using `RUN` / `RUN_STREAM`, `GET_DIFF`, and `KILL`.
- MCP exposes exactly **six tools**: `sandbox_run`, `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, `sandbox_list`, `sandbox_ping`. No extra admin tools.
- The GitHub Action is a **composite action** with small Node helper scripts (standard library only). It supports Linux and macOS hosted runners for v1.
- Version pinning: one version controls the npm package, daemon binary, and release assets. Release assets always ship with a `SHA256SUMS` file.
- All test and commit paths stay local. No cloud service, no telemetry, and no host `shell` execution from MCP inputs.
- Standard GitHub-hosted runners are free for public repositories. The Action and CI jobs must not require paid runner types or repository secrets for normal runs.
