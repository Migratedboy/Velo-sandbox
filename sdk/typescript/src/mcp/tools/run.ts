import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { SandboxError } from "../../errors.js";
import { CommandBuildError, buildCommandProgram, parseShellWords } from "../../testing/wrappers.js";
import {
  cancelledError,
  McpToolError,
  resolveWorkspace,
  validateEnv,
  validateNetworkAllow,
  validateSecrets,
  validateVolumes,
} from "../policy.js";
import { ProgressReporter } from "../progress.js";
import { boundResult, stripDiffContent } from "../results.js";
import { runInputSchema, TOOL_DEFS } from "../schemas.js";
import type { SandboxLike, ToolContext, ToolExtra } from "../types.js";
import type { RunResult, RunStreamOptions } from "../../types.js";
import { ownedEntry, toolError, toolSuccess } from "./common.js";

type RunInput = ReturnType<typeof runInputSchema.parse>;

function buildRunProgram(input: RunInput, runtimeForWrapper: string): string {
  const hasCode = input.code !== undefined;
  const hasCommand = input.command !== undefined;
  if (hasCode === hasCommand) {
    throw new McpToolError("INVALID_REQUEST", "provide exactly one of code or command");
  }
  if (hasCode && input.shell) {
    throw new McpToolError("INVALID_REQUEST", "shell is only valid with command");
  }
  if (hasCode) {
    if ((input.code ?? "").length === 0) throw new McpToolError("INVALID_REQUEST", "code must not be empty");
    return input.code as string;
  }
  let argv: string[];
  if (Array.isArray(input.command)) {
    if (input.shell) throw new McpToolError("INVALID_REQUEST", "shell:true requires command to be a string");
    argv = input.command;
  } else {
    const command = input.command as string;
    if (input.shell) {
      argv = ["/bin/sh", "-c", command];
    } else {
      try {
        argv = parseShellWords(command);
      } catch (err) {
        throw new McpToolError("INVALID_REQUEST", err instanceof CommandBuildError ? err.message : String(err));
      }
    }
  }
  if (argv.length === 0) throw new McpToolError("INVALID_REQUEST", "command must not be empty");
  try {
    return buildCommandProgram(runtimeForWrapper, argv);
  } catch (err) {
    throw new McpToolError("INVALID_REQUEST", err instanceof CommandBuildError ? err.message : String(err));
  }
}

function buildRunOptions(
  context: ToolContext,
  input: RunInput,
  program: string,
  extra: ToolExtra,
  progress: ProgressReporter,
): RunStreamOptions {
  const options: RunStreamOptions = {
    code: program,
    onStdout: (data) => progress.push("stdout", data),
    onStderr: (data) => progress.push("stderr", data),
  };
  if (input.runtime !== undefined) options.runtime = input.runtime;
  if (input.cwd !== undefined) options.cwd = input.cwd;
  if (input.timeoutMs !== undefined) options.timeoutMs = input.timeoutMs;
  if (input.maxMemoryMiB !== undefined) options.maxMemoryMiB = input.maxMemoryMiB;
  if (input.maxCpuCores !== undefined) options.maxCpuCores = input.maxCpuCores;
  const env = validateEnv(input.env);
  if (env) options.env = env;
  const volumes = validateVolumes(context.policy, input.volumes);
  if (volumes) options.volumes = volumes;
  const secrets = validateSecrets(input.secrets);
  if (secrets) options.secrets = secrets;
  const networkAllow = validateNetworkAllow(context.policy, input.networkAllow);
  if (networkAllow) options.networkAllow = networkAllow;
  return options;
}

async function runWithCancellation(
  sandbox: SandboxLike,
  options: RunStreamOptions,
  signal: AbortSignal | undefined,
  progress: ProgressReporter,
): Promise<RunResult> {
  if (signal?.aborted) throw cancelledError();
  let cancelled = false;
  let killPromise: Promise<void> | undefined;
  const sendKill = (): Promise<void> => {
    if (!killPromise) {
      killPromise = sandbox.kill().catch(() => undefined);
    }
    return killPromise;
  };
  const onAbort = (): void => {
    if (cancelled) return;
    cancelled = true;
    progress.stop();
    void sendKill();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await sandbox.runStream(options);
    if (cancelled) {
      await sendKill();
      // If abort happened before the sandbox ID was known, kill again now that the run ended.
      await sandbox.kill().catch(() => undefined);
      throw cancelledError();
    }
    return result;
  } catch (err) {
    if (cancelled) {
      await sendKill();
      await sandbox.kill().catch(() => undefined);
      throw cancelledError();
    }
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

function finalizeRunResult(context: ToolContext, result: RunResult, includeDiffContent: boolean): Record<string, unknown> {
  const fileDiffs = includeDiffContent ? result.fileDiffs : stripDiffContent(result.fileDiffs);
  const payload = {
    ...result,
    fileDiffs,
    resultTruncated: false,
  };
  return boundResult(payload, context.policy.maxResultBytes) as unknown as Record<string, unknown>;
}

async function executeRun(context: ToolContext, input: RunInput, extra: ToolExtra): Promise<Record<string, unknown>> {
  if (input.sandboxId !== undefined && input.workspace !== undefined) {
    throw new McpToolError("INVALID_REQUEST", "workspace cannot be changed for an existing sandboxId");
  }
  if (input.code !== undefined && input.command !== undefined) {
    throw new McpToolError("INVALID_REQUEST", "provide exactly one of code or command");
  }
  if (input.code === undefined && input.command === undefined) {
    throw new McpToolError("INVALID_REQUEST", "provide exactly one of code or command");
  }
  if (input.code !== undefined && input.shell) {
    throw new McpToolError("INVALID_REQUEST", "shell is only valid with command");
  }
  // Validate feature flags and paths before creating a sandbox or starting progress.
  validateVolumes(context.policy, input.volumes);
  validateNetworkAllow(context.policy, input.networkAllow);

  const progressToken = extra._meta?.progressToken;
  const progress = new ProgressReporter(progressToken, extra.sendNotification, context.policy.progressIntervalMs);

  if (input.sandboxId !== undefined) {
    const sandboxId = input.sandboxId;
    const entry = ownedEntry(context, sandboxId, context.sessions);
    const runtimeForWrapper = input.runtime ?? entry.meta.runtime;
    const program = buildRunProgram(input, runtimeForWrapper);
    const options = buildRunOptions(context, input, program, extra, progress);
    try {
      const result = await context.sessions.enqueue(
        sandboxId,
        async (signal) => {
          try {
            const res = await runWithCancellation(entry.sandbox, options, signal, progress);
            context.sessions.touch(sandboxId);
            return res;
          } catch (err) {
            if (err instanceof McpToolError && err.code === "CANCELLED") {
              context.sessions.remove(sandboxId);
              throw err;
            }
            if (err instanceof SandboxError && err.code === "NOT_FOUND") {
              context.sessions.remove(sandboxId);
              throw new McpToolError(
                "NOT_FOUND",
                `sandbox session expired or inactive: ${sandboxId}; start a new sandbox with sandbox_run`,
                err.requestId,
              );
            }
            throw err;
          }
        },
        extra.signal,
      );
      await progress.finish();
      return finalizeRunResult(context, result, input.includeDiffContent !== false);
    } catch (err) {
      progress.stop();
      throw err;
    }
  }

  const workspace = resolveWorkspace(context.policy, input.workspace);
  const runtime = input.runtime ?? "node";
  const program = buildRunProgram(input, runtime);
  const options = buildRunOptions(context, input, program, extra, progress);
  let sandbox: SandboxLike | undefined;
  try {
    sandbox = context.createSandbox(workspace, {
      runtime,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs,
      maxMemoryMiB: input.maxMemoryMiB,
      maxCpuCores: input.maxCpuCores,
    });
    const result = await runWithCancellation(sandbox, options, extra.signal, progress);
    context.sessions.add(sandbox, {
      sandboxId: result.sandboxId,
      workspace,
      runtime,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    });
    await progress.finish();
    return finalizeRunResult(context, result, input.includeDiffContent !== false);
  } catch (err) {
    progress.stop();
    if (sandbox) await sandbox.kill().catch(() => undefined);
    throw err;
  }
}

export async function runTool(context: ToolContext, args: unknown, extra: ToolExtra): Promise<CallToolResult> {
  try {
    const input = runInputSchema.parse(args);
    const result = await executeRun(context, input, extra);
    return toolSuccess(result);
  } catch (err) {
    return toolError(err, context, extra.requestId);
  }
}

export const runDef = {
  name: "sandbox_run" as const,
  config: {
    title: TOOL_DEFS.sandbox_run.title,
    description: TOOL_DEFS.sandbox_run.description,
    inputSchema: runInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  handler: runTool,
};
