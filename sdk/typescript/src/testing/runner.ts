import { SandboxError } from "../errors.js";
import { buildShardEnv } from "./env.js";
import { planShards, resolveCommand, validateShards } from "./plan.js";
import { compareByteOrder, TestingError } from "./discover.js";
import type {
  ExecuteShardRequest,
  RunTestSuiteOptions,
  ShardPlan,
  ShardResult,
  TestReport,
} from "./types.js";

function emptyResult(plan: ShardPlan, resolvedCommand: string[]): ShardResult {
  return {
    index: plan.index,
    total: plan.total,
    targets: [...plan.targets],
    resolvedCommand: [...resolvedCommand],
    skipped: true,
    cancelled: false,
    ok: true,
    exitCode: 0,
    durationMs: 0,
    timedOut: false,
    truncated: false,
    warmHit: false,
    stdout: "",
    stderr: "",
    warnings: [],
    fileDiffs: [],
  };
}

function errorResult(plan: ShardPlan, resolvedCommand: string[], code: string, message: string): ShardResult {
  return {
    index: plan.index,
    total: plan.total,
    targets: [...plan.targets],
    resolvedCommand: [...resolvedCommand],
    skipped: false,
    cancelled: code === "CANCELLED",
    ok: false,
    exitCode: code === "CANCELLED" ? 130 : 2,
    durationMs: 0,
    timedOut: false,
    truncated: false,
    warmHit: false,
    stdout: "",
    stderr: "",
    warnings: [],
    fileDiffs: [],
    error: { code, message },
  };
}

type StopReason = "fail-fast" | "infra";

/**
 * Run a test suite across parallel sandboxes.
 * The caller injects executeShard; the CLI supplies one backed by Sandbox.
 */
export async function runTestSuite(options: RunTestSuiteOptions): Promise<TestReport> {
  const started = Date.now();
  validateShards(options.shards);
  if (options.command.length === 0) throw new TestingError("INVALID_REQUEST", "command must not be empty");
  // Validate resolution before starting any sandbox.
  resolveCommand(options.command, [], { noTargets: options.noTargets, shell: options.shell });

  const shards = options.shards;
  const maxParallel = Math.max(1, Math.min(options.maxParallel ?? shards, shards));
  const plans = planShards(options.targets, shards);
  const results: Array<ShardResult | undefined> = new Array(shards).fill(undefined);
  const controllers = new Map<number, AbortController>();
  const aborted = new Set<number>();
  const externalSignal = options.signal;
  let externalAborted = externalSignal?.aborted ?? false;
  let stopReason: StopReason | null = null;

  const onExternalAbort = (): void => {
    externalAborted = true;
    for (const controller of controllers.values()) controller.abort();
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const resolveForPlan = (plan: ShardPlan): string[] =>
    resolveCommand(options.command, plan.targets, { noTargets: options.noTargets, shell: options.shell });

  const abortOthers = (exceptIndex: number): void => {
    for (const [index, controller] of controllers) {
      if (index === exceptIndex) continue;
      if (!aborted.has(index)) {
        aborted.add(index);
        controller.abort();
      }
    }
  };

  const stopMessage = (): string =>
    stopReason === "infra" ? "cancelled after shard infrastructure error" : "cancelled by --fail-fast";

  const isRunnable = (plan: ShardPlan): boolean => options.noTargets || plan.targets.length > 0;
  const runOne = async (plan: ShardPlan): Promise<ShardResult> => {
    const resolved = resolveForPlan(plan);
    if (!isRunnable(plan)) {
      return emptyResult(plan, resolved);
    }
    if (externalAborted) {
      return errorResult(plan, resolved, "CANCELLED", "shard cancelled");
    }
    if (stopReason !== null) {
      return errorResult(plan, resolved, "CANCELLED", stopMessage());
    }
    const controller = new AbortController();
    controllers.set(plan.index, controller);
    const attempt = async (): Promise<ShardResult> => {
      const env = buildShardEnv(options.env, plan.index, plan.total, plan.targets);
      const request: ExecuteShardRequest = {
        plan,
        argv: resolved,
        env,
        signal: controller.signal,
      };
      if (options.streamOutput && options.onShardOutput) {
        request.onStdout = (chunk) => options.onShardOutput?.(plan.index, plan.total, "stdout", chunk);
        request.onStderr = (chunk) => options.onShardOutput?.(plan.index, plan.total, "stderr", chunk);
      }
      const shardStarted = Date.now();
      try {
        const run = await options.executeShard(request);
        const cancelled = controller.signal.aborted;
        const base: ShardResult = {
          index: plan.index,
          total: plan.total,
          targets: [...plan.targets],
          resolvedCommand: [...resolved],
          skipped: false,
          cancelled,
          ok: !cancelled && run.exitCode === 0 && !run.timedOut,
          exitCode: run.exitCode,
          durationMs: run.durationMs > 0 ? run.durationMs : Date.now() - shardStarted,
          timedOut: run.timedOut,
          truncated: run.truncated,
          warmHit: run.warmHit,
          stdout: run.stdout,
          stderr: run.stderr,
          warnings: [...run.warnings],
          fileDiffs: [...run.fileDiffs],
        };
        if (cancelled) {
          base.ok = false;
          base.exitCode = run.exitCode === 0 ? 130 : run.exitCode;
          base.error = { code: "CANCELLED", message: "shard cancelled" };
        }
        return base;
      } catch (err) {
        if (controller.signal.aborted) {
          return errorResult(plan, resolved, "CANCELLED", "shard cancelled");
        }
        if (err instanceof SandboxError) {
          return errorResult(plan, resolved, err.code, err.message);
        }
        return errorResult(plan, resolved, "INTERNAL", err instanceof Error ? err.message : String(err));
      }
    };

    let result = await attempt();
    const retries = options.retry ?? 0;
    for (let i = 0; i < retries && !result.ok && !result.cancelled && !result.error && !controller.signal.aborted; i++) {
      result = await attempt();
    }
    controllers.delete(plan.index);
    if (result.ok === false && !result.cancelled && !result.skipped && !externalAborted) {
      const infra = result.error !== undefined && result.error.code !== "CANCELLED";
      if (infra) {
        stopReason = "infra";
        abortOthers(plan.index);
      } else if (options.failFast) {
        if (stopReason === null) stopReason = "fail-fast";
        abortOthers(plan.index);
      }
    }
    return result;
  };

  // Promise pool over runnable shard plans; results stay indexed by shard index.
  const pending = plans.filter(isRunnable);
  for (const plan of plans) {
    if (!isRunnable(plan)) results[plan.index] = emptyResult(plan, resolveForPlan(plan));
  }
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const slot = next++;
      if (slot >= pending.length) return;
      const plan = pending[slot];
      results[plan.index] = await runOne(plan);
    }
  };
  const workerCount = Math.min(maxParallel, pending.length);
  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < workerCount; i++) workers.push(worker());
  await Promise.all(workers);
  externalSignal?.removeEventListener("abort", onExternalAbort);

  const shardResults = plans.map(
    (plan, index) => results[index] ?? errorResult(plan, resolveForPlan(plan), "INTERNAL", "shard did not run"),
  );

  const infraError = shardResults.some(
    (shard) => shard.error !== undefined && shard.error.code !== "CANCELLED",
  );
  const anyFailed = shardResults.some((shard) => !shard.ok && !shard.skipped);
  const exitCode = infraError ? 2 : anyFailed ? 1 : 0;
  const targets = [...options.targets].sort(compareByteOrder);
  const report: TestReport = {
    schemaVersion: 1,
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - started,
    workspace: options.workspace,
    runtime: options.runtime,
    cwd: options.cwd,
    shards,
    command: [...options.command],
    targets,
    shardResults,
  };
  return report;
}
