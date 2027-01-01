import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Sandbox } from "../sandbox.js";
import { VERSION } from "../version.js";
import { createDefaultDaemon, type DaemonLike } from "./daemon.js";
import { buildPolicy, MCP_HELP, parseMcpOptions, UsageError } from "./options.js";
import { createMcpServer } from "./server.js";
import { SessionStore } from "./sessions.js";
import type { Policy, SandboxFactory, ToolContext } from "./types.js";

export interface McpIoOptions {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  daemon?: DaemonLike;
  createSandbox?: SandboxFactory;
  handleSignals?: boolean;
}

const defaultSandboxFactory = (policy: Policy): SandboxFactory => (workspace, defaults) =>
  new Sandbox({
    workspace,
    runtime: defaults.runtime,
    cwd: defaults.cwd,
    timeoutMs: defaults.timeoutMs,
    maxMemoryMiB: defaults.maxMemoryMiB,
    maxCpuCores: defaults.maxCpuCores,
    endpoint: policy.endpoint,
    token: policy.token,
  });

export async function runMcpCli(argv: string[], options: McpIoOptions = {}): Promise<number> {
  const input = options.stdin ?? process.stdin;
  const output = options.stdout ?? process.stdout;
  const errorOutput = options.stderr ?? process.stderr;
  const log = (line: string): void => {
    try {
      errorOutput.write(line + "\n");
    } catch {
      // stderr closed
    }
  };

  let parsed;
  try {
    parsed = parseMcpOptions(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      log(`sandbox-mcp: ${err.message}`);
      log("Try: sandbox-mcp --help");
      return 2;
    }
    throw err;
  }
  if (parsed.help) {
    output.write(MCP_HELP);
    return 0;
  }

  let policy: Policy;
  try {
    policy = buildPolicy(parsed, options.env ?? process.env);
  } catch (err) {
    if (err instanceof UsageError) {
      log(`sandbox-mcp: ${err.message}`);
      return 2;
    }
    throw err;
  }

  const sessions = new SessionStore();
  const daemon: DaemonLike = options.daemon ?? createDefaultDaemon(policy, log);
  const context: ToolContext = {
    policy,
    sessions,
    daemon,
    createSandbox: options.createSandbox ?? defaultSandboxFactory(policy),
  };
  const server = createMcpServer(context, VERSION);
  const transport = new StdioServerTransport(input as NodeJS.ReadableStream & any, output as NodeJS.WritableStream & any);

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      const owned = sessions.all();
      const kills = Promise.allSettled(owned.map((item) => item.sandbox.kill()));
      await Promise.race([
        kills,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          timer.unref?.();
        }),
      ]);
      await Promise.race([
        daemon.stop().catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3500);
          timer.unref?.();
        }),
      ]);
      await server.close().catch(() => undefined);
    })();
    return cleanupPromise;
  };

  const onOutputError = (err: NodeJS.ErrnoException): void => {
    if (err && err.code !== "EPIPE") log(`sandbox-mcp: stdout error: ${err.message}`);
  };
  output.on("error", onOutputError as (err: Error) => void);

  try {
    await server.connect(transport);
  } catch (err) {
    log(`sandbox-mcp: failed to start stdio transport: ${err instanceof Error ? err.message : String(err)}`);
    await cleanup();
    output.off("error", onOutputError as (err: Error) => void);
    return 1;
  }

  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  let finished = false;
  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    resolveDone(code);
  };

  const eof = (): void => {
    void cleanup().finally(() => finish(0));
  };
  input.once("end", eof);
  input.once("close", eof);

  if (options.handleSignals !== false) {
    let signalCount = 0;
    const onSignal = (signal: NodeJS.Signals): void => {
      signalCount += 1;
      const code = signal === "SIGINT" ? 130 : 143;
      if (signalCount > 1) {
        process.exit(code);
      }
      log(`sandbox-mcp: received ${signal}; shutting down`);
      void cleanup().finally(() => {
        finish(code);
        process.exit(code);
      });
    };
    const onFatal = (err: unknown): void => {
      log(`sandbox-mcp: fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      void cleanup().finally(() => {
        finish(1);
        process.exit(1);
      });
    };
    const onSigint = (): void => onSignal("SIGINT");
    const onSigterm = (): void => onSignal("SIGTERM");
    const onUncaught = (err: unknown): void => onFatal(err);
    const onRejection = (reason: unknown): void => onFatal(reason);
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onRejection);
  }

  const code = await done;
  input.off("end", eof);
  input.off("close", eof);
  output.off("error", onOutputError as (err: Error) => void);
  await cleanup();
  return code;
}
