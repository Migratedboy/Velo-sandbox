import net from "node:net";
import type { FileDiff } from "../../src/types.js";

export interface WireRequest {
  reqId: string;
  op: string;
  payload?: any;
  token?: string;
}

export interface FakeRunOutcome {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  durationMs?: number;
  timedOut?: boolean;
  truncated?: boolean;
  warmHit?: boolean;
  warnings?: string[];
  fileDiffs?: FileDiff[];
  delayMs?: number;
  waitForKill?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface FakeEvent {
  type: "start" | "end";
  op: string;
  sandboxId?: string;
  time: number;
}

export interface FakeDaemonOptions {
  expectedToken?: string;
  ping?: Record<string, unknown>;
  defaultRun?: FakeRunOutcome;
  onRun?: (payload: any, daemon: FakeDaemon) => FakeRunOutcome | Promise<FakeRunOutcome>;
  listenPort?: number;
}

export class FakeDaemon {
  requests: WireRequest[] = [];
  events: FakeEvent[] = [];
  sandboxes = new Map<string, FileDiff[]>();
  killedIds: string[] = [];
  defaultRun: FakeRunOutcome = {
    stdout: "ok\n",
    fileDiffs: [{ path: "out.txt", change: "added", kind: "file", size: 3, content: "ok\n" }],
  };
  onRun?: (payload: any, daemon: FakeDaemon) => FakeRunOutcome | Promise<FakeRunOutcome>;
  pingPayload: Record<string, unknown>;
  closed = false;
  endpoint = "";
  private expectedToken?: string;
  private requestedPort = 0;
  private server: net.Server;
  private sockets = new Set<net.Socket>();
  private counter = 0;
  private killWaiters = new Map<string, Array<() => void>>();

  constructor(options: FakeDaemonOptions = {}) {
    this.expectedToken = options.expectedToken;
    this.requestedPort = options.listenPort ?? 0;
    if (options.defaultRun) this.defaultRun = options.defaultRun;
    this.onRun = options.onRun;
    this.pingPayload = {
      version: "0.2.0",
      platform: process.platform === "win32" ? "linux" : process.platform,
      protocol: "sandbox-engine/1",
      capabilities: ["run", "diff", "commit", "kill", "volumes", "secrets", "network-allow", "streaming", "runtimes"],
      runtimes: [
        { name: "node", available: true },
        { name: "python", available: true },
        { name: "bash", available: true },
        { name: "ruby", available: false },
      ],
      ...options.ping,
    };
    this.server = net.createServer((socket) => this.handleSocket(socket));
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.server.once("error", onError);
      this.server.listen({ host: "127.0.0.1", port: this.requestedPort }, () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const address = this.server.address() as net.AddressInfo;
    this.endpoint = `tcp://127.0.0.1:${address.port}`;
    return this.endpoint;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    for (const waiters of this.killWaiters.values()) {
      for (const resolve of waiters) resolve();
    }
    this.killWaiters.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handleSocket(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 4 + length) return;
      const body = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      let req: WireRequest;
      try {
        req = JSON.parse(body.toString("utf8")) as WireRequest;
      } catch {
        this.writeFrame(socket, { reqId: "", ok: false, error: { code: "BAD_REQUEST", message: "bad json" } });
        socket.end();
        return;
      }
      this.requests.push(req);
      void this.dispatch(socket, req);
    });
  }

  private writeFrame(socket: net.Socket, body: unknown): void {
    if (socket.destroyed) return;
    try {
      const json = Buffer.from(JSON.stringify(body), "utf8");
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE(json.length, 0);
      socket.write(Buffer.concat([header, json]));
    } catch {
      // socket closed
    }
  }

  private respond(socket: net.Socket, req: WireRequest, payload: unknown): void {
    this.writeFrame(socket, { reqId: req.reqId, ok: true, payload });
    socket.end();
  }

  private fail(socket: net.Socket, req: WireRequest, code: string, message: string): void {
    this.writeFrame(socket, { reqId: req.reqId, ok: false, error: { code, message } });
    socket.end();
  }

  private newSandboxId(): string {
    this.counter += 1;
    return `sb-${this.counter}`;
  }

  private async waitForKill(sandboxId: string): Promise<void> {
    await new Promise<void>((resolve) => {
      if (this.closed || !this.sandboxes.has(sandboxId)) {
        resolve();
        return;
      }
      const list = this.killWaiters.get(sandboxId) ?? [];
      list.push(resolve);
      this.killWaiters.set(sandboxId, list);
    });
  }

  private resolveOutcome(payload: any, sandboxId: string): Promise<FakeRunOutcome> | FakeRunOutcome {
    const base = this.onRun ? this.onRun(payload, this) : this.defaultRun;
    return Promise.resolve(base).then(async (outcome) => {
      if (outcome.errorCode) return outcome;
      if (outcome.waitForKill) {
        await this.waitForKill(sandboxId);
        return { ...outcome, exitCode: outcome.exitCode ?? 130 };
      }
      if (outcome.delayMs && outcome.delayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, outcome.delayMs);
          timer.unref?.();
          const waiters = this.killWaiters.get(sandboxId) ?? [];
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
          this.killWaiters.set(sandboxId, waiters);
        });
      }
      return outcome;
    });
  }

  private async dispatch(socket: net.Socket, req: WireRequest): Promise<void> {
    if (this.expectedToken !== undefined && req.token !== this.expectedToken) {
      this.fail(socket, req, "UNAUTHORIZED", "invalid or missing token");
      return;
    }
    switch (req.op) {
      case "PING":
        this.respond(socket, req, this.pingPayload);
        return;
      case "RUN":
      case "RUN_STREAM": {
        const stream = req.op === "RUN_STREAM";
        const payload = req.payload ?? {};
        let sandboxId: string;
        if (payload.sandboxId) {
          if (!this.sandboxes.has(payload.sandboxId)) {
            this.fail(socket, req, "NOT_FOUND", `sandbox ${payload.sandboxId} not found`);
            return;
          }
          sandboxId = payload.sandboxId;
        } else {
          sandboxId = this.newSandboxId();
          this.sandboxes.set(sandboxId, []);
        }
        if (stream) {
          this.writeFrame(socket, {
            reqId: req.reqId,
            ok: true,
            payload: { type: "started", data: sandboxId },
          });
        }
        this.events.push({ type: "start", op: req.op, sandboxId, time: Date.now() });
        const outcome = await this.resolveOutcome(payload, sandboxId);
        if (outcome.errorCode) {
          if (!payload.sandboxId) this.sandboxes.delete(sandboxId);
          this.events.push({ type: "end", op: req.op, sandboxId, time: Date.now() });
          if (stream) this.writeFrame(socket, { reqId: req.reqId, ok: false, error: { code: outcome.errorCode, message: outcome.errorMessage ?? outcome.errorCode } });
          else this.fail(socket, req, outcome.errorCode, outcome.errorMessage ?? outcome.errorCode);
          if (stream) socket.end();
          return;
        }
        const files = outcome.fileDiffs ?? [];
        if (this.sandboxes.has(sandboxId)) this.sandboxes.set(sandboxId, files);
        const result = {
          sandboxId,
          stdout: outcome.stdout ?? "",
          stderr: outcome.stderr ?? "",
          exitCode: outcome.exitCode ?? 0,
          durationMs: outcome.durationMs ?? 1,
          timedOut: outcome.timedOut ?? false,
          truncated: outcome.truncated ?? false,
          warmHit: outcome.warmHit ?? false,
          warnings: outcome.warnings ?? [],
          fileDiffs: files,
        };
        if (stream) {
          if (result.stdout) this.writeFrame(socket, { reqId: req.reqId, ok: true, payload: { type: "stdout", data: result.stdout } });
          if (result.stderr) this.writeFrame(socket, { reqId: req.reqId, ok: true, payload: { type: "stderr", data: result.stderr } });
          this.writeFrame(socket, {
            reqId: req.reqId,
            ok: true,
            payload: { type: "done", ...result },
          });
          socket.end();
        } else {
          this.respond(socket, req, result);
        }
        this.events.push({ type: "end", op: req.op, sandboxId, time: Date.now() });
        return;
      }
      case "GET_DIFF": {
        const sandboxId = req.payload?.sandboxId as string;
        if (!this.sandboxes.has(sandboxId)) {
          this.fail(socket, req, "NOT_FOUND", `sandbox ${sandboxId} not found`);
          return;
        }
        this.respond(socket, req, { sandboxId, files: this.sandboxes.get(sandboxId) ?? [] });
        return;
      }
      case "COMMIT": {
        const sandboxId = req.payload?.sandboxId as string;
        if (!this.sandboxes.has(sandboxId)) {
          this.fail(socket, req, "NOT_FOUND", `sandbox ${sandboxId} not found`);
          return;
        }
        const files = this.sandboxes.get(sandboxId) ?? [];
        this.sandboxes.delete(sandboxId);
        this.respond(socket, req, { sandboxId, files });
        return;
      }
      case "KILL": {
        const sandboxId = req.payload?.sandboxId as string;
        this.killedIds.push(sandboxId);
        this.sandboxes.delete(sandboxId);
        const waiters = this.killWaiters.get(sandboxId) ?? [];
        this.killWaiters.delete(sandboxId);
        for (const resolve of waiters) resolve();
        this.respond(socket, req, { sandboxId, killed: true });
        return;
      }
      default:
        this.fail(socket, req, "INVALID_REQUEST", `unknown op ${req.op}`);
    }
  }
}

export async function startFakeDaemon(options: FakeDaemonOptions = {}): Promise<FakeDaemon> {
  const daemon = new FakeDaemon(options);
  await daemon.start();
  return daemon;
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
