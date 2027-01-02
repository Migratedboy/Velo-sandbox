#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import process from "node:process";
import { callDaemon, resolveEndpoint } from "./client.js";
import { mcpCommand } from "./cli/mcp.js";
import { testCommand } from "./cli/test.js";
import { SandboxError } from "./errors.js";
import { Sandbox } from "./sandbox.js";
import { VERSION } from "./version.js";

const HELP = `sb - client for the local sandbox-engine daemon

Usage:
  sb run [options] [code...]
  sb ping [--endpoint URL] [--token TOKEN] [--socket PATH]
  sb test [options] [--] <command...>
  sb mcp [options]
  sb help

Run options:
  -w, --workspace DIR    Host workspace (default: current directory)
  -r, --runtime NAME     node | python | bash (default: node)
      --cwd DIR          Working directory inside the workspace (default: .)
      --timeout-ms N     Wall-clock timeout per run
      --memory-mib N     RAM cap in MiB
      --cpu N            CPU core cap
  -c, --code CODE        Code to run (default: positional args or stdin)
  -f, --file PATH        Read code from a file
      --commit           Apply changed files to the host (default: discard)
      --json             Print { run, commit } JSON to stdout
  -q, --quiet            Hide change and warning lines on stderr
      --endpoint URL     unix:///path or tcp://127.0.0.1:port
      --token TOKEN      Auth token (default: SANDBOX_ENGINE_TOKEN)
      --socket PATH      Shortcut for unix:// socket path
  -h, --help             Show this help

Examples:
  sb run -w . "console.log('hello')"
  sb run -w . -r bash --commit "printf 'x\\n' > out.txt"
  echo "print(6 * 7)" | sb run -w . -r python
  sb ping --endpoint tcp://127.0.0.1:7522 --token testtoken
  sb test -w . --shards 4 --reporter json --output sb-report.json -- node --test
  sb test -w . --files "tests/test_*.py" -- pytest {targets}
  sb mcp --root /abs/projects --auto-start   (run sandbox-mcp --help for MCP options)
`;

class CliError extends Error {}

interface RunCliOptions {
  workspace?: string;
  runtime?: string;
  cwd?: string;
  timeoutMs?: number;
  maxMemoryMiB?: number;
  maxCpuCores?: number;
  endpoint?: string;
  socketPath?: string;
  token?: string;
  commit: boolean;
  json: boolean;
  quiet: boolean;
  help: boolean;
  code?: string;
  file?: string;
  positionals: string[];
}

function parseIntegerFlag(name: string, raw: string): number {
  if (!/^\d+$/.test(raw)) throw new CliError(`invalid ${name}: ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new CliError(`invalid ${name}: ${raw}`);
  return value;
}

function parseFloatFlag(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new CliError(`invalid ${name}: ${raw}`);
  return value;
}

function parseRunArgs(argv: string[]): RunCliOptions {
  const opts: RunCliOptions = { commit: false, json: false, quiet: false, help: false, positionals: [] };
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    if (afterDoubleDash || !arg.startsWith("-") || arg === "-") {
      opts.positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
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
      if (next === undefined) throw new CliError(`option ${arg} needs a value`);
      return next;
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
      case "-r":
      case "--runtime":
        opts.runtime = takeValue();
        break;
      case "--cwd":
        opts.cwd = takeValue();
        break;
      case "--timeout-ms":
        opts.timeoutMs = parseIntegerFlag("--timeout-ms", takeValue());
        break;
      case "--memory-mib":
        opts.maxMemoryMiB = parseIntegerFlag("--memory-mib", takeValue());
        break;
      case "--cpu":
        opts.maxCpuCores = parseFloatFlag("--cpu", takeValue());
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
      case "-c":
      case "--code":
        opts.code = takeValue();
        break;
      case "-f":
      case "--file":
        opts.file = takeValue();
        break;
      case "--commit":
        if (inline !== undefined) throw new CliError("--commit does not take a value");
        opts.commit = true;
        break;
      case "--json":
        if (inline !== undefined) throw new CliError("--json does not take a value");
        opts.json = true;
        break;
      case "-q":
      case "--quiet":
        if (inline !== undefined) throw new CliError(`${arg} does not take a value`);
        opts.quiet = true;
        break;
      default:
        throw new CliError(`unknown option: ${arg}`);
    }
  }
  return opts;
}

const NO_CODE = "no code given; pass code, --file PATH, or pipe code on stdin";

async function resolveCode(opts: RunCliOptions): Promise<string> {
  let code: string;
  if (opts.code !== undefined) {
    code = opts.code;
  } else if (opts.file !== undefined) {
    code = await readFile(opts.file, "utf8");
  } else if (opts.positionals.length > 0) {
    code = opts.positionals.join(" ");
  } else if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    code = Buffer.concat(chunks).toString("utf8");
  } else {
    throw new CliError(NO_CODE);
  }
  if (code.length === 0) throw new CliError(NO_CODE);
  return code;
}

async function runCommand(argv: string[]): Promise<number> {
  const opts = parseRunArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const code = await resolveCode(opts);

  const sb = new Sandbox({
    workspace: opts.workspace ?? process.cwd(),
    runtime: opts.runtime,
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs,
    maxMemoryMiB: opts.maxMemoryMiB,
    maxCpuCores: opts.maxCpuCores,
    endpoint: opts.endpoint,
    socketPath: opts.socketPath,
    token: opts.token,
  });

  try {
    const run = await sb.run(code);
    let commit = null;
    if (opts.commit) {
      commit = await sb.commit();
    } else {
      await sb.kill();
    }

    if (opts.json) {
      process.stdout.write(JSON.stringify({ run, commit }, null, 2) + "\n");
    } else {
      if (run.stdout) process.stdout.write(run.stdout);
      if (run.stderr) process.stderr.write(run.stderr);
      if (!opts.quiet) {
        for (const warning of run.warnings) {
          process.stderr.write(`[sb] warning: ${warning}\n`);
        }
        if (run.fileDiffs.length > 0) {
          const count = run.fileDiffs.length;
          const changes = run.fileDiffs.map((f) => `${f.change} ${f.path}`).join(", ");
          const action = opts.commit ? "committed" : "discarded; use --commit to apply";
          process.stderr.write(`[sb] ${count} ${count === 1 ? "change" : "changes"}: ${changes} (${action})\n`);
        }
      }
    }

    const exitCode = run.exitCode ?? 0;
    return Math.min(255, Math.max(0, exitCode));
  } catch (err) {
    await sb.kill().catch(() => undefined);
    throw err;
  }
}

async function pingCommand(argv: string[]): Promise<number> {
  let endpoint: string | undefined;
  let socketPath: string | undefined;
  let token: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const takeValue = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new CliError(`option ${arg} needs a value`);
      return next;
    };
    switch (arg) {
      case "-h":
      case "--help":
        process.stdout.write(HELP);
        return 0;
      case "--endpoint":
        endpoint = takeValue();
        break;
      case "--socket":
        socketPath = takeValue();
        break;
      case "--token":
        token = takeValue();
        break;
      default:
        throw new CliError(`unknown ping option: ${arg}`);
    }
  }
  const response = await callDaemon(
    resolveEndpoint({ endpoint, socketPath }),
    "PING",
    {},
    token ?? process.env.SANDBOX_ENGINE_TOKEN,
    5000,
  );
  process.stdout.write(JSON.stringify(response.payload ?? {}, null, 2) + "\n");
  return 0;
}

async function dispatch(argv: string[]): Promise<number> {
  if (argv.length === 0) {
    process.stdout.write(HELP);
    return 0;
  }
  const first = argv[0];
  if (first === "help" || first === "--help" || first === "-h") {
    process.stdout.write(HELP);
    return 0;
  }
  if (first === "version" || first === "--version" || first === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (first === "ping") return await pingCommand(argv.slice(1));
  if (first === "test") return await testCommand(argv.slice(1));
  if (first === "mcp") return await mcpCommand(argv.slice(1));
  const rest = first === "run" ? argv.slice(1) : argv;
  return await runCommand(rest);
}

async function main(): Promise<void> {
  let exitCode: number;
  try {
    exitCode = await dispatch(process.argv.slice(2));
  } catch (err) {
    if (err instanceof SandboxError) {
      process.stderr.write(`sb: ${err.code}: ${err.message}\n`);
    } else if (err instanceof CliError) {
      process.stderr.write(`sb: ${err.message}\n`);
    } else {
      process.stderr.write(`sb: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    exitCode = 2;
  }
  process.exitCode = exitCode;
}

void main();
