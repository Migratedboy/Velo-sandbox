import fs from "node:fs";
import { resolveEndpoint } from "../client.js";
import { VERSION } from "../version.js";
import type { Policy } from "./types.js";

export class UsageError extends Error {}

export interface ParsedMcpOptions {
  roots: string[];
  readOnly: boolean;
  allowNetwork: boolean;
  allowVolume: boolean;
  autoStart: boolean;
  autoStartIdleTTL: number;
  daemonBin?: string;
  endpoint?: string;
  socketPath?: string;
  token?: string;
  maxResultBytes: number;
  progressIntervalMs: number;
  help: boolean;
}

export const MCP_HELP = `sandbox-mcp ${VERSION} - stdio MCP server for sandbox-engine

Usage:
  sandbox-mcp [options]
  sb mcp [options]

Options:
  --root DIR                 Allowed workspace root; repeatable (default: current directory)
  --read-only                Block sandbox_commit and writable volume mounts
  --allow-network            Allow networkAllow entries in sandbox_run (default: deny)
  --allow-volume             Allow volumes under --root in sandbox_run (default: deny)
  --auto-start               Start a local sandboxd when a local endpoint is unreachable
  --auto-start-idle-ttl SEC  Idle TTL for a self-started daemon (default: 600)
  --daemon-bin PATH          Daemon binary for --auto-start (default: SANDBOX_ENGINE_DAEMON or sandboxd)
  --endpoint URL             unix:///path or tcp://127.0.0.1:port
  --socket PATH              Shortcut for unix:// socket path
  --token TOKEN              Auth token (default: SANDBOX_ENGINE_TOKEN; prefer the env var)
  --max-result-bytes N       Total JSON result bound per call (default: 1048576, min 65536)
  --progress-interval-ms N   Minimum interval between progress notifications (default: 100)
  -h, --help                 Show this help

Tools:
  sandbox_run, sandbox_diff, sandbox_commit, sandbox_kill, sandbox_list, sandbox_ping

Examples:
  sandbox-mcp --root /abs/projects --endpoint unix:///tmp/sandbox-engine.sock
  sb mcp --root /abs/projects --auto-start
`;

function takeValue(argv: string[], index: number, inline: string | undefined, flag: string): { value: string; next: number } {
  if (inline !== undefined) return { value: inline, next: index };
  const value = argv[index + 1];
  if (value === undefined) throw new UsageError(`option ${flag} needs a value`);
  return { value, next: index + 1 };
}

function parseInteger(name: string, raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) throw new UsageError(`invalid ${name}: ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`invalid ${name}: ${raw} (must be ${min}..${max})`);
  }
  return value;
}

export function parseMcpOptions(argv: string[]): ParsedMcpOptions {
  const opts: ParsedMcpOptions = {
    roots: [],
    readOnly: false,
    allowNetwork: false,
    allowVolume: false,
    autoStart: false,
    autoStartIdleTTL: 600,
    maxResultBytes: 1048576,
    progressIntervalMs: 100,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline: string | undefined;
    if (arg.startsWith("--") && arg.includes("=")) {
      const index = arg.indexOf("=");
      inline = arg.slice(index + 1);
      arg = arg.slice(0, index);
    }
    switch (arg) {
      case "-h":
      case "--help":
        if (inline !== undefined) throw new UsageError(`${arg} does not take a value`);
        opts.help = true;
        break;
      case "--root": {
        const v = takeValue(argv, i, inline, arg);
        opts.roots.push(v.value);
        i = v.next;
        break;
      }
      case "--read-only":
        if (inline !== undefined) throw new UsageError(`${arg} does not take a value`);
        opts.readOnly = true;
        break;
      case "--allow-network":
        if (inline !== undefined) throw new UsageError(`${arg} does not take a value`);
        opts.allowNetwork = true;
        break;
      case "--allow-volume":
        if (inline !== undefined) throw new UsageError(`${arg} does not take a value`);
        opts.allowVolume = true;
        break;
      case "--auto-start":
        if (inline !== undefined) throw new UsageError(`${arg} does not take a value`);
        opts.autoStart = true;
        break;
      case "--auto-start-idle-ttl": {
        const v = takeValue(argv, i, inline, arg);
        opts.autoStartIdleTTL = parseInteger("--auto-start-idle-ttl", v.value, 1, 86400);
        i = v.next;
        break;
      }
      case "--daemon-bin": {
        const v = takeValue(argv, i, inline, arg);
        if (!v.value.trim()) throw new UsageError("--daemon-bin must not be empty");
        opts.daemonBin = v.value;
        i = v.next;
        break;
      }
      case "--endpoint": {
        const v = takeValue(argv, i, inline, arg);
        if (!v.value.trim()) throw new UsageError("--endpoint must not be empty");
        opts.endpoint = v.value;
        i = v.next;
        break;
      }
      case "--socket": {
        const v = takeValue(argv, i, inline, arg);
        if (!v.value.trim()) throw new UsageError("--socket must not be empty");
        opts.socketPath = v.value;
        i = v.next;
        break;
      }
      case "--token": {
        const v = takeValue(argv, i, inline, arg);
        opts.token = v.value;
        i = v.next;
        break;
      }
      case "--max-result-bytes": {
        const v = takeValue(argv, i, inline, arg);
        opts.maxResultBytes = parseInteger("--max-result-bytes", v.value, 65536, 16 << 20);
        i = v.next;
        break;
      }
      case "--progress-interval-ms": {
        const v = takeValue(argv, i, inline, arg);
        opts.progressIntervalMs = parseInteger("--progress-interval-ms", v.value, 0, 5000);
        i = v.next;
        break;
      }
      default:
        throw new UsageError(`unknown option: ${arg}`);
    }
  }
  return opts;
}

/** Build the runtime policy from parsed options, resolving roots on the host filesystem. */
export function buildPolicy(options: ParsedMcpOptions, env: NodeJS.ProcessEnv = process.env): Policy {
  const rawRoots = options.roots.length > 0 ? options.roots : [process.cwd()];
  const roots: string[] = [];
  for (const root of rawRoots) {
    let real: string;
    try {
      real = fs.realpathSync(root);
    } catch {
      throw new UsageError(`root does not exist: ${root}`);
    }
    if (!fs.statSync(real).isDirectory()) throw new UsageError(`root is not a directory: ${root}`);
    if (!roots.includes(real)) roots.push(real);
  }
  const endpoint = resolveEndpoint({ endpoint: options.endpoint, socketPath: options.socketPath });
  const token = options.token ?? (env.SANDBOX_ENGINE_TOKEN || undefined);
  return {
    roots,
    readOnly: options.readOnly,
    allowNetwork: options.allowNetwork,
    allowVolume: options.allowVolume,
    autoStart: options.autoStart,
    autoStartIdleTTL: options.autoStartIdleTTL,
    daemonBin: options.daemonBin,
    endpoint,
    token,
    maxResultBytes: options.maxResultBytes,
    progressIntervalMs: options.progressIntervalMs,
  };
}
