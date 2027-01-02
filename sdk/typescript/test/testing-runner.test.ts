import assert from "node:assert/strict";
import test from "node:test";
import { SandboxError } from "../src/errors.js";
import { runTestSuite } from "../src/testing/runner.js";
import type { ExecuteShardRequest, RunTestSuiteOptions } from "../src/testing/types.js";
import type { RunResult } from "../src/types.js";

function runResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    sandboxId: "sb",
    stdout: "",
    stderr: "",
    exitCode: 0,
    durationMs: 5,
    timedOut: false,
    truncated: false,
    warmHit: false,
    warnings: [],
    fileDiffs: [],
    ...overrides,
  };
}

function baseOptions(overrides: Partial<RunTestSuiteOptions>): RunTestSuiteOptions {
  return {
    workspace: "/tmp/proj",
    runtime: "node",
    cwd: ".",
    shards: 1,
    command: ["node", "--test"],
    targets: [],
    shell: false,
    noTargets: false,
    timeoutMs: 30000,
    env: {},
    reporter: "json",
    quiet: false,
    failFast: false,
    executeShard: async () => runResult(),
    ...overrides,
  };
}

test("runs shards in parallel up to maxParallel and preserves index order", async () => {
  let active = 0;
  let peak = 0;
  const seen: ExecuteShardRequest[] = [];
  const report = await runTestSuite(
    baseOptions({
      shards: 4,
      maxParallel: 2,
      targets: ["a.test.js", "b.test.js", "c.test.js", "d.test.js"],
      executeShard: async (request) => {
        seen.push(request);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return runResult({ stdout: `shard ${request.plan.index}` });
      },
    }),
  );
  assert.equal(peak, 2);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.shardResults.map((shard) => shard.index), [0, 1, 2, 3]);
  assert.equal(report.shardResults[0].stdout, "shard 0");
  const byIndex = new Map(seen.map((request) => [request.plan.index, request]));
  assert.equal(byIndex.get(0)?.env.SB_SHARD_INDEX, "0");
  assert.equal(byIndex.get(0)?.env.SB_SHARD_TOTAL, "4");
  assert.equal(byIndex.get(0)?.env.SB_TEST_TARGETS, "a.test.js");
  assert.deepEqual(byIndex.get(2)?.argv, ["node", "--test", "c.test.js"]);
  assert.deepEqual(report.shardResults[1].resolvedCommand, ["node", "--test", "b.test.js"]);
});

test("empty shards are skipped when shards exceed targets", async () => {
  const report = await runTestSuite(
    baseOptions({ shards: 4, targets: ["a.test.js", "b.test.js"] }),
  );
  assert.equal(report.shardResults.length, 4);
  assert.equal(report.shardResults[0].skipped, false);
  assert.equal(report.shardResults[1].skipped, false);
  assert.equal(report.shardResults[2].skipped, true);
  assert.equal(report.shardResults[3].skipped, true);
  assert.equal(report.exitCode, 0);
});

test("sandbox errors produce exit code 2 and shard error details", async () => {
  const report = await runTestSuite(
    baseOptions({
      shards: 2,
      targets: ["a.test.js", "b.test.js"],
      executeShard: async (request) => {
        if (request.plan.index === 1) throw new SandboxError("SANDBOX_SETUP", "no runtime");
        return runResult();
      },
    }),
  );
  assert.equal(report.exitCode, 2);
  assert.equal(report.ok, false);
  assert.equal(report.shardResults[1].ok, false);
  assert.deepEqual(report.shardResults[1].error, { code: "SANDBOX_SETUP", message: "no runtime" });
});

test("failed command produces exit code 1 and timeout flag", async () => {
  const report = await runTestSuite(
    baseOptions({
      shards: 2,
      targets: ["a.test.js", "b.test.js"],
      executeShard: async (request) =>
        runResult(
          request.plan.index === 0
            ? { exitCode: 7 }
            : { exitCode: 1, timedOut: true },
        ),
    }),
  );
  assert.equal(report.exitCode, 1);
  assert.equal(report.shardResults[0].exitCode, 7);
  assert.equal(report.shardResults[1].timedOut, true);
  assert.equal(report.shardResults[1].ok, false);
});

test("fail-fast aborts running shards and marks pending shards cancelled", async () => {
  const aborted: number[] = [];
  const started: number[] = [];
  const report = await runTestSuite(
    baseOptions({
      shards: 3,
      maxParallel: 2,
      failFast: true,
      targets: ["a.test.js", "b.test.js", "c.test.js"],
      executeShard: async (request) => {
        started.push(request.plan.index);
        if (request.plan.index === 1) return runResult({ exitCode: 1 });
        return await new Promise<RunResult>((resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            aborted.push(request.plan.index);
            reject(new Error("aborted"));
          });
        });
      },
    }),
  );
  assert.equal(report.exitCode, 1);
  assert.deepEqual(started.sort(), [0, 1]);
  assert.deepEqual(aborted, [0]);
  assert.equal(report.shardResults[0].cancelled, true);
  assert.equal(report.shardResults[2].cancelled, true);
  assert.equal(report.shardResults[1].ok, false);
  assert.equal(report.shardResults[1].cancelled, false);
});

test("infrastructure error cancels running and pending shards even without fail-fast", async () => {
  const aborted: number[] = [];
  const started: number[] = [];
  const report = await runTestSuite(
    baseOptions({
      shards: 3,
      maxParallel: 2,
      failFast: false,
      targets: ["a.test.js", "b.test.js", "c.test.js"],
      executeShard: async (request) => {
        started.push(request.plan.index);
        if (request.plan.index === 1) throw new SandboxError("SANDBOX_SETUP", "no runtime");
        return await new Promise<RunResult>((resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            aborted.push(request.plan.index);
            reject(new Error("aborted"));
          });
        });
      },
    }),
  );
  assert.equal(report.exitCode, 2);
  assert.equal(report.ok, false);
  assert.deepEqual(started.sort(), [0, 1]);
  assert.deepEqual(aborted, [0]);
  assert.equal(report.shardResults[0].cancelled, true);
  assert.equal(report.shardResults[1].error?.code, "SANDBOX_SETUP");
  assert.equal(report.shardResults[2].cancelled, true);
  assert.equal(report.shardResults[2].error?.code, "CANCELLED");
});

test("retry re-runs a failed shard until it passes", async () => {
  let calls = 0;
  const report = await runTestSuite(
    baseOptions({
      shards: 1,
      targets: ["a.test.js"],
      retry: 2,
      executeShard: async () => {
        calls += 1;
        return calls === 1 ? runResult({ exitCode: 1, stderr: "flaky" }) : runResult({ exitCode: 0 });
      },
    }),
  );
  assert.equal(calls, 2);
  assert.equal(report.exitCode, 0);
  assert.equal(report.shardResults[0].ok, true);
});

test("pre-aborted external signal cancels shards without executing", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const report = await runTestSuite(
    baseOptions({
      shards: 2,
      targets: ["a.test.js", "b.test.js"],
      signal: controller.signal,
      executeShard: async () => {
        calls += 1;
        return runResult();
      },
    }),
  );
  assert.equal(calls, 0);
  assert.equal(report.shardResults.every((shard) => shard.cancelled), true);
  assert.equal(report.exitCode, 1);
});
