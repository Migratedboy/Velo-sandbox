import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { Sandbox } from "../sandbox.js";
import { CommandBuildError, buildCommandProgram, normalizeRuntimeName } from "../testing/wrappers.js";
import { discoverTargets, normalizePattern, compareByteOrder, TestingError } from "../testing/discover.js";
import { buildCliPolicy } from "../testing/policy-adapter.js";
import { resolveWorkspace, validateVolumes, validateNetworkAllow } from "../mcp/policy.js";
import { McpToolError } from "../mcp/policy.js";
import { planShards, validateShards } from "../testing/plan.js";
import { isReservedEnvName, parseEnvAssignments, ENV_NAME } from "../testing/env.js";
import { renderJson, renderJUnit, renderText, writeFileAtomic } from "../testing/reporters.js";
import { runTestSuite } from "../testing/runner.js";
import type { ExecuteShardFn, ReporterKind, RunTestSuiteOptions, TestPlanDocument, TestReport } from "../testing/types.js";

const TEST_HELP = `sb test - run tests in parallel sandboxes

Usage:
  sb test [options] [--] <command...>

Options:
  -w, --workspace DIR       Host workspace (default: current directory)
      --root DIR            Allowed workspace/volume root; repeatable (default: derived from inputs)
      --read-only           Block writable volume mounts
      --allow-network       Allow --network-allow entries
      --allow-volume        Allow --volume mounts
  -r, --runtime NAME        Runtime for the wrapper (default: node)
      --cwd DIR             Working directory inside the workspace (default: .)
      --shards N            Parallel shard count, 1-64, or "auto" (default: 1)
      --max-parallel N      Cap concurrent shards (default: shard count)
      --files GLOB          Target glob relative to the workspace; repeatable; replaces the preset
      --no-targets          Do not add targets to the command; still set env vars
      --shell               Run the command through /bin/sh -c with shell-quoted args
      --fail-fast           Kill other shards after the first failed shard
      --retry N             Re-run failed shards up to N times
      --only-failed FILE    Run only shards marked failed in a prior JSON report
      --timeout-ms N        Per-shard timeout, 10-120000 (default: 30000)
      --memory-mib N        Per-shard memory cap in MiB
      --cpu N               Per-shard CPU cap
      --env KEY=VALUE       Extra env var for every shard; repeatable
      --volume HOST:SANDBOX[:ro]  Mount a host directory; repeatable
      --secret NAME         Secret name injected into every shard; repeatable
      --network-allow HOST[:PORT]  Allow-list entry; repeatable
      --reporter FORMAT     text | json | junit (default: text)
      --output FILE         Write the report to a file (atomic replace)
      --summary-json FILE   Also write the JSON report to this file
      --plan-json FILE      Write the shard plan as JSON
      --dry-run             Print the shard plan and exit without running
  -q, --quiet               Hide summary and warning lines
      --endpoint URL        unix:///path or tcp://127.0.0.1:port
      --socket PATH         Shortcut for unix:// socket path
      --token TOKEN         Auth token (default: SANDBOX_ENGINE_TOKEN)
  -h, --help                Show this help

Tests never commit changes. --commit is not valid here.

Examples:
  sb test -w examples/task-cli -- node --test
  sb test -w . --shards 4 -- node --test
  sb test -w . --files "tests/test_*.py" -- pytest {targets}
  sb test -w . --shards 4 --reporter json --output sb-report.json -- node --test
  sb test -w . --shards 4 --reporter junit --output junit.xml -- node --test
`;

class TestCliError extends Error {}

interface ParsedTestArgs {
  workspace?: string;
  roots: string[];
  readOnly: boolean;
  allowNetwork: boolean;
  allowVolume: boolean;
  runtime: string;
  cwd: string;
  shards?: number;
  explicitShards: boolean;
  maxParallel?: number;
  files: string[];
  noTargets: boolean;
  shell: boolean;
  failFast: boolean;
  timeoutMs: number;
  maxMemoryMiB?: number;
  maxCpuCores?: number;
  env: Record<string, string>;
  volumes: Array<{ hostPath: string; sandboxPath: string; readOnly?: boolean }>;
  secrets: string[];
  networkAllow: string[];
  reporter: ReporterKind;
  output?: string;
  summaryJson?: string;
  planJson?: string;
  dryRun: boolean;
  quiet: boolean;
  retry: number;
  onlyFailed?: string;
  endpoint?: string;
  socketPath?: string;
  token?: string;
  help: boolean;
  command: string[];
}

function parsePositiveInt(name: string, raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) throw new TestCliError(`invalid ${name}: ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TestCliError(`${name} must be an integer between ${min} and ${max}: ${raw}`);
  }
  return value;
}

function parseFloatInRange(name: string, raw: string, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new TestCliError(`${name} must be between ${min} and ${max}: ${raw}`);
  }
  return value;
}

function parseActiveShards(raw: string): number {
  if (raw === "auto") {
    const cpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
    const memGiB = Math.floor(os.totalmem() / (1024 * 1024 * 1024));
    return Math.max(1, Math.min(64, cpus || 1, Math.max(1, memGiB)));
  }
  return parsePositiveInt("--shards", raw, 1, 64);
}

function parseVolume(raw: string): { hostPath: string; sandboxPath: string; readOnly?: boolean } {
  let value = raw;
  let readOnly: boolean | undefined;
  if (value.endsWith(":ro")) {
    readOnly = true;
    value = value.slice(0, -3);
  } else if (value.endsWith(":rw")) {
    readOnly = false;
    value = value.slice(0, -3);
  }
  const index = value.lastIndexOf(":");
  if (index <= 0) throw new TestCliError(`invalid --volume ${JSON.stringify(raw)}; expected HOST:SANDBOX[:ro]`);
  const hostPath = value.slice(0, index);
  const sandboxPath = value.slice(index + 1);
  if (!sandboxPath || sandboxPath.startsWith("/") || sandboxPath.startsWith("\\") || /^[A-Za-z]:/.test(sandboxPath)) {
    throw new TestCliError(`volume sandbox path must be relative: ${raw}`);
  }
  const clean = path.posix.normalize(sandboxPath.replace(/\\/g, "/"));
  if (clean === ".." || clean.startsWith("../") || clean === ".") {
    throw new TestCliError(`volume sandbox path must not escape the workspace: ${raw}`);
  }
  const host = path.resolve(hostPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(host);
  } catch {
    throw new TestCliError(`volume host path not found: ${hostPath}`);
  }
  if (!stat.isDirectory()) throw new TestCliError(`volume host path is not a directory: ${hostPath}`);
  return readOnly === undefined ? { hostPath: host, sandboxPath: clean } : { hostPath: host, sandboxPath: clean, readOnly };
}

function parseTestArgs(argv: string[]): ParsedTestArgs {
  const opts: ParsedTestArgs = {
    roots: [],
    readOnly: false,
    allowNetwork: false,
    allowVolume: false,
    runtime: "node",
    cwd: ".",
    explicitShards: false,
    files: [],
    noTargets: false,
    shell: false,
    failFast: false,
    timeoutMs: 30000,
    env: {},
    volumes: [],
    secrets: [],
    networkAllow: [],
    reporter: "text",
    dryRun: false,
    quiet: false,
    retry: 0,
    help: false,
    command: [],
  };
  const envEntries: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    if (arg === "--") {
      opts.command = argv.slice(i + 1);
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      opts.command = argv.slice(i);
      break;
    }
    let inline: string | undefined;
    if (arg.startsWith("--") && arg.includes("=")) {
      const index = arg.indexOf("=");
      inline = arg.slice(index + 1);
      arg = arg.slice(0, index);
    }
    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined) throw new TestCliError(`option ${arg} needs a value`);
      return next;
    };
    const rejectInline = (): void => {
      if (inline !== undefined) throw new TestCliError(`${arg} does not take a value`);
    };
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-w":
      case "--workspace":
        opts.workspace = takeValue();
        break;
      case "--root":
        opts.roots.push(takeValue());
        break;
      case "--read-only":
        rejectInline();
        opts.readOnly = true;
        break;
      case "--allow-network":
        rejectInline();
        opts.allowNetwork = true;
        break;
      case "--allow-volume":
        rejectInline();
        opts.allowVolume = true;
        break;
      case "-r":
      case "--runtime":
        opts.runtime = takeValue();
        break;
      case "--cwd":
        opts.cwd = takeValue();
        break;
      case "--shards":
        opts.shards = parseActiveShards(takeValue());
        opts.explicitShards = true;
        break;
      case "--max-parallel":
        opts.maxParallel = parsePositiveInt("--max-parallel", takeValue(), 1, 64);
        break;
      case "--files":
        opts.files.push(takeValue());
        break;
      case "--no-targets":
        rejectInline();
        opts.noTargets = true;
        break;
      case "--shell":
        rejectInline();
        opts.shell = true;
        break;
      case "--fail-fast":
        rejectInline();
        opts.failFast = true;
        break;
      case "--timeout-ms":
        opts.timeoutMs = parsePositiveInt("--timeout-ms", takeValue(), 10, 120000);
        break;
      case "--memory-mib":
        opts.maxMemoryMiB = parsePositiveInt("--memory-mib", takeValue(), 32, 8192);
        break;
      case "--cpu":
        opts.maxCpuCores = parseFloatInRange("--cpu", takeValue(), 0.1, 8.0);
        break;
      case "--env":
        envEntries.push(takeValue());
        break;
      case "--volume":
        opts.volumes.push(parseVolume(takeValue()));
        break;
      case "--secret": {
        const name = takeValue();
        if (!ENV_NAME.test(name)) throw new TestCliError(`invalid secret name: ${name}`);
        opts.secrets.push(name);
        break;
      }
      case "--network-allow": {
        const entry = takeValue();
        if (!entry.trim() || entry.length > 255) throw new TestCliError(`invalid --network-allow entry: ${entry}`);
        opts.networkAllow.push(entry);
        break;
      }
      case "--reporter": {
        const value = takeValue();
        if (value !== "text" && value !== "json" && value !== "junit") {
          throw new TestCliError(`--reporter must be text, json, or junit: ${value}`);
        }
        opts.reporter = value;
        break;
      }
      case "--output":
        opts.output = takeValue();
        break;
      case "--summary-json":
        opts.summaryJson = takeValue();
        break;
      case "--plan-json":
        opts.planJson = takeValue();
        break;
      case "--dry-run":
        rejectInline();
        opts.dryRun = true;
        break;
      case "--retry":
        opts.retry = parsePositiveInt("--retry", takeValue(), 0, 20);
        break;
      case "--only-failed":
        opts.onlyFailed = takeValue();
        break;
      case "-q":
      case "--quiet":
        rejectInline();
        opts.quiet = true;
        break;
      case "--endpoint":
        opts.endpoint = takeValue();
        break;
      case "--socket":
        opts.socketPath = takeValue();
        break;
      case "--token":
        opts.token = takeValue();
        break;
      case "--commit":
        throw new TestCliError("unknown option: --commit; tests never commit changes");
      default:
        throw new TestCliError(`unknown option: ${arg}`);
    }
  }
  opts.env = parseEnvAssignments(envEntries);
  if (opts.secrets.length > 32) throw new TestCliError("--secret may be repeated at most 32 times");
  return opts;
}

function requireParentDir(file: string, label: string): void {
  const directory = path.dirname(path.resolve(file));
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    throw new TestCliError(`${label} parent directory does not exist: ${directory}`);
  }
}

function readOnlyFailedTargets(file: string, workspace: string, command: string[]): { targets: string[]; shards: number } {
  let parsed: TestReport;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8")) as TestReport;
  } catch (err) {
    throw new TestCliError(`cannot read --only-failed report ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.shardResults)) {
    throw new TestCliError(`--only-failed report is not a schema version 1 report: ${file}`);
  }
  if (parsed.workspace) {
    const canonical = (value: string): string => {
      try {
        return fs.realpathSync(value);
      } catch {
        return path.resolve(value);
      }
    };
    if (canonical(parsed.workspace) !== canonical(workspace)) {
      throw new TestCliError("--only-failed report workspace does not match --workspace");
    }
  }
  if (Array.isArray(parsed.command) && JSON.stringify(parsed.command) !== JSON.stringify(command)) {
    throw new TestCliError("--only-failed report command does not match the current command");
  }
  const failed = parsed.shardResults.filter((shard) => !shard.ok && !shard.skipped);
  const targets = new Set<string>();
  for (const shard of failed) for (const target of shard.targets) targets.add(target);
  if (targets.size === 0) throw new TestCliError("--only-failed report has no failed shards to run");
  return { targets: [...targets].sort(compareByteOrder), shards: Math.max(1, failed.length) };
}

function renderPlanText(
  shards: number,
  plans: Array<{ index: number; total: number; targets: string[] }>,
  noTargets: boolean,
): string {
  const lines: string[] = [`[sb test] plan: ${shards} ${shards === 1 ? "shard" : "shards"}`];
  for (const plan of plans) {
    if (plan.targets.length === 0) {
      const note = noTargets ? "(no targets; runs command as-is)" : "(empty, skipped)";
      lines.push(`[sb test] shard ${plan.index + 1}/${plan.total}: ${note}`);
    } else {
      lines.push(`[sb test] shard ${plan.index + 1}/${plan.total}: ${plan.targets.join(" ")}`);
    }
  }
  return lines.join("\n") + "\n";
}

interface LineBuffer {
  remainder: string;
  index: number;
  total: number;
  stream: "stdout" | "stderr";
}

class LinePrefixer {
  private readonly buffers = new Map<string, LineBuffer>();
  constructor(
    private readonly prefixEnabled: boolean,
    private readonly write: (stream: "stdout" | "stderr", text: string) => void,
  ) {}
  push(index: number, total: number, stream: "stdout" | "stderr", chunk: string): void {
    const key = `${index}:${stream}`;
    const entry = this.buffers.get(key) ?? { remainder: "", index, total, stream };
    const combined = entry.remainder + chunk;
    const parts = combined.split("\n");
    entry.remainder = parts.pop() ?? "";
    this.buffers.set(key, entry);
    const prefix = this.prefixEnabled ? `[shard ${index + 1}/${total}] ` : "";
    for (const line of parts) this.write(stream, prefix + line + "\n");
  }
  flush(): void {
    for (const entry of this.buffers.values()) {
      if (entry.remainder.length === 0) continue;
      const prefix = this.prefixEnabled ? `[shard ${entry.index + 1}/${entry.total}] ` : "";
      this.write(entry.stream, prefix + entry.remainder + "\n");
    }
    this.buffers.clear();
  }
}

export async function testCommand(argv: string[]): Promise<number> {
  let opts: ParsedTestArgs;
  try {
    opts = parseTestArgs(argv);
  } catch (err) {
    process.stderr.write(`sb test: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(TEST_HELP);
    return 0;
  }
  if (opts.command.length === 0) {
    process.stderr.write("sb test: no command given; usage: sb test [options] [--] <command...>\n");
    return 2;
  }

  let report: TestReport | undefined;
  let abortController: AbortController | undefined;
  let signalExit = 0;
  try {
    // Validate runtime and options before any work.
    try {
      normalizeRuntimeName(opts.runtime);
    } catch (err) {
      throw new TestCliError(err instanceof Error ? err.message : String(err));
    }
    if (opts.timeoutMs < 10 || opts.timeoutMs > 120000) throw new TestCliError("--timeout-ms must be 10-120000");
    if (opts.onlyFailed && opts.noTargets) throw new TestCliError("--only-failed cannot be combined with --no-targets");
    if (opts.onlyFailed && opts.files.length > 0) throw new TestCliError("--only-failed cannot be combined with --files");
    for (const file of [opts.output, opts.summaryJson, opts.planJson]) {
      if (file) {
        const label = file === opts.output ? "--output" : file === opts.summaryJson ? "--summary-json" : "--plan-json";
        requireParentDir(file, label);
      }
    }
    for (const pattern of opts.files) normalizePattern(pattern);

    const workspaceInput = opts.workspace ?? process.cwd();
    let policy;
    try {
      policy = buildCliPolicy({
        roots: opts.roots,
        inputs: [workspaceInput, ...opts.volumes.map((volume) => volume.hostPath)],
        readOnly: opts.readOnly,
        allowNetwork: opts.allowNetwork,
        allowVolume: opts.allowVolume,
      });
    } catch (err) {
      throw new TestCliError(err instanceof Error ? err.message : String(err));
    }
    let workspace: string;
    try {
      workspace = resolveWorkspace(policy, workspaceInput);
    } catch (err) {
      throw new TestCliError(err instanceof McpToolError ? `${err.code}: ${err.message}` : String(err));
    }
    try {
      const validated = validateVolumes(policy, opts.volumes);
      if (validated) opts.volumes = validated;
    } catch (err) {
      throw new TestCliError(err instanceof McpToolError ? `${err.code}: ${err.message}` : String(err));
    }
    try {
      const validatedNetwork = validateNetworkAllow(policy, opts.networkAllow);
      opts.networkAllow = validatedNetwork ?? [];
    } catch (err) {
      throw new TestCliError(err instanceof McpToolError ? `${err.code}: ${err.message}` : String(err));
    }

    let shards = opts.shards ?? 1;
    let targets: string[];
    if (opts.noTargets) {
      targets = [];
      if (opts.shards !== undefined) {
        try {
          validateShards(shards);
        } catch (err) {
          throw new TestCliError(err instanceof Error ? err.message : String(err));
        }
      }
    } else if (opts.onlyFailed) {
      const prior = readOnlyFailedTargets(opts.onlyFailed, workspace, opts.command);
      targets = prior.targets;
      if (!opts.explicitShards) shards = prior.shards;
    } else {
      targets = discoverTargets({ workspace, runtime: opts.runtime, files: opts.files });
    }

    // Shared env validation also rejects reserved names early.
    for (const key of Object.keys(opts.env)) {
      if (isReservedEnvName(key)) throw new TestCliError(`env var ${key} is reserved by sb test`);
    }

    const plans = planShards(targets, shards);
    const planDoc: TestPlanDocument = { schemaVersion: 1, shards, targets, plans };

    if (opts.dryRun) {
      if (opts.planJson) writeFileAtomic(opts.planJson, JSON.stringify(planDoc, null, 2) + "\n");
      if (opts.reporter === "json") {
        process.stdout.write(JSON.stringify(planDoc, null, 2) + "\n");
      } else {
        process.stdout.write(renderPlanText(shards, plans, opts.noTargets));
      }
      return 0;
    }

    const prefixer = new LinePrefixer(shards > 1, (stream, text) => {
      if (stream === "stdout") process.stdout.write(text);
      else process.stderr.write(text);
    });

    const streamOutput = opts.reporter === "text";
    const executeShard: ExecuteShardFn = async (request) => {
      const sandbox = new Sandbox({
        workspace,
        runtime: opts.runtime,
        cwd: opts.cwd,
        timeoutMs: opts.timeoutMs,
        maxMemoryMiB: opts.maxMemoryMiB,
        maxCpuCores: opts.maxCpuCores,
        endpoint: opts.endpoint,
        socketPath: opts.socketPath,
        token: opts.token,
      });
      const program = buildCommandProgram(opts.runtime, request.argv);
      const kill = (): Promise<void> => sandbox.kill().catch(() => undefined);
      const onAbort = (): void => {
        void kill();
      };
      if (request.signal.aborted) {
        await kill();
        throw new Error("shard cancelled");
      }
      request.signal.addEventListener("abort", onAbort, { once: true });
      const runOptions = {
        code: program,
        cwd: opts.cwd,
        timeoutMs: opts.timeoutMs,
        env: request.env,
        ...(opts.maxMemoryMiB !== undefined ? { maxMemoryMiB: opts.maxMemoryMiB } : {}),
        ...(opts.maxCpuCores !== undefined ? { maxCpuCores: opts.maxCpuCores } : {}),
        ...(opts.volumes.length > 0 ? { volumes: opts.volumes } : {}),
        ...(opts.secrets.length > 0 ? { secrets: opts.secrets } : {}),
        ...(opts.networkAllow.length > 0 ? { networkAllow: opts.networkAllow } : {}),
      };
      try {
        // Always use RUN_STREAM so the sandbox ID arrives early and abort can kill
        // an in-flight run (fail-fast, SIGINT) in every reporter mode. Without
        // callbacks the output is simply buffered for the report.
        return await sandbox.runStream({
          ...runOptions,
          ...(streamOutput && request.onStdout
            ? { onStdout: request.onStdout, onStderr: request.onStderr }
            : {}),
        });
      } finally {
        request.signal.removeEventListener("abort", onAbort);
        await kill();
      }
    };

    const suiteOptions: RunTestSuiteOptions = {
      workspace,
      runtime: opts.runtime,
      cwd: opts.cwd,
      shards,
      maxParallel: opts.maxParallel,
      command: opts.command,
      targets,
      shell: opts.shell,
      noTargets: opts.noTargets,
      timeoutMs: opts.timeoutMs,
      env: opts.env,
      reporter: opts.reporter,
      quiet: opts.quiet,
      failFast: opts.failFast,
      retry: opts.retry,
      streamOutput,
      executeShard,
      onShardOutput: streamOutput ? (index, total, stream, chunk) => prefixer.push(index, total, stream, chunk) : undefined,
    };

    abortController = new AbortController();
    const onSignal = (signal: NodeJS.Signals): void => {
      if (signalExit !== 0) {
        process.exit(signalExit);
        return;
      }
      signalExit = signal === "SIGINT" ? 130 : 143;
      abortController?.abort();
    };
    const sigintHandler = (): void => onSignal("SIGINT");
    const sigtermHandler = (): void => onSignal("SIGTERM");
    process.on("SIGINT", sigintHandler);
    process.on("SIGTERM", sigtermHandler);
    suiteOptions.signal = abortController.signal;

    try {
      report = await runTestSuite(suiteOptions);
    } finally {
      process.removeListener("SIGINT", sigintHandler);
      process.removeListener("SIGTERM", sigtermHandler);
      if (streamOutput) prefixer.flush();
    }
    if (signalExit !== 0) report.exitCode = signalExit;

    if (opts.planJson) writeFileAtomic(opts.planJson, JSON.stringify(planDoc, null, 2) + "\n");

    if (opts.reporter === "json") {
      const content = renderJson(report);
      if (opts.output) writeFileAtomic(opts.output, content);
      else process.stdout.write(content);
    } else if (opts.reporter === "junit") {
      const content = renderJUnit(report);
      if (opts.output) writeFileAtomic(opts.output, content);
      else process.stdout.write(content);
    } else {
      const summary = renderText(report);
      if (opts.output) {
        writeFileAtomic(opts.output, summary);
        if (!opts.quiet) process.stdout.write(summary);
      } else if (!opts.quiet) {
        process.stdout.write(summary);
      }
    }
    if (opts.summaryJson) writeFileAtomic(opts.summaryJson, renderJson(report));

    // JSON/JUnit stdout stays clean; surface infrastructure errors on stderr.
    if (opts.reporter !== "text") {
      for (const shard of report.shardResults) {
        if (shard.error && shard.error.code !== "CANCELLED") {
          process.stderr.write(
            `[sb test] shard ${shard.index + 1}/${shard.total} error (${shard.error.code}): ${shard.error.message}\n`,
          );
        }
      }
    }

    if (!opts.quiet) {
      const truncated = report.shardResults.filter((shard) => shard.truncated).length;
      if (truncated > 0) {
        process.stderr.write(
          `[sb test] warning: output truncated in ${truncated} ${truncated === 1 ? "shard" : "shards"}\n`,
        );
      }
      const changed = report.shardResults.reduce((count, shard) => count + shard.fileDiffs.length, 0);
      if (changed > 0) {
        process.stderr.write(
          `[sb test] ${changed} file ${changed === 1 ? "change" : "changes"} discarded across shards\n`,
        );
      }
      if (shards > 1 && opts.volumes.some((volume) => !volume.readOnly)) {
        process.stderr.write("[sb test] warning: writable volume mounted in parallel shards; tests can race on the host\n");
      }
      if (shards > 1 && opts.maxMemoryMiB !== undefined && shards * opts.maxMemoryMiB > 2048) {
        process.stderr.write(
          `[sb test] warning: each shard gets its own limits; total memory can reach ${shards * opts.maxMemoryMiB} MiB\n`,
        );
      }
    }
    return report.exitCode;
  } catch (err) {
    if (err instanceof TestingError || err instanceof TestCliError || err instanceof CommandBuildError || err instanceof McpToolError) {
      const code = err instanceof McpToolError ? `${err.code}: ` : err instanceof TestingError ? `${err.code}: ` : "";
      process.stderr.write(`sb test: ${code}${err.message}\n`);
    } else if (err instanceof Error) {
      process.stderr.write(`sb test: ${err.message}\n`);
    } else {
      process.stderr.write(`sb test: ${String(err)}\n`);
    }
    return signalExit !== 0 ? signalExit : 2;
  }
}
