import net from "node:net";
import { randomUUID } from "node:crypto";
import { SandboxError } from "./errors.js";

export const MAX_FRAME_BYTES = 16 << 20;

export interface EndpointOptions {
  endpoint?: string;
  socketPath?: string;
}

/** Resolve the daemon endpoint from options, environment, or platform default. */
export function resolveEndpoint(options: EndpointOptions = {}): string {
  if (options.endpoint) return options.endpoint;
  if (options.socketPath) return `unix://${options.socketPath}`;
  const envEndpoint = process.env.SANDBOX_ENGINE_ENDPOINT;
  if (envEndpoint) return envEndpoint;
  const envSocket = process.env.SANDBOX_ENGINE_SOCKET;
  if (envSocket) return envSocket.startsWith("/") ? `unix://${envSocket}` : envSocket;
  return process.platform === "win32" ? "tcp://127.0.0.1:7522" : "unix:///tmp/sandbox-engine.sock";
}

export interface WireRequest {
  reqId: string;
  op: string;
  payload?: unknown;
  token?: string;
}

export interface WireResponse {
  reqId: string;
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string };
}

interface Endpoint {
  kind: "unix";
  path: string;
}

interface TcpEndpoint {
  kind: "tcp";
  host: string;
  port: number;
}

type ParsedEndpoint = Endpoint | TcpEndpoint;

export function parseEndpoint(endpoint: string): ParsedEndpoint {
  const value = endpoint.trim();
  if (value.startsWith("unix://")) {
    const path = value.slice("unix://".length);
    if (!path) {
      throw new SandboxError("INVALID_REQUEST", "unix:// endpoint requires a socket path");
    }
    return { kind: "unix", path };
  }
  if (value.startsWith("/")) {
    return { kind: "unix", path: value };
  }
  if (value.startsWith("tcp://")) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new SandboxError("INVALID_REQUEST", `invalid TCP endpoint: ${endpoint}`);
    }
    const port = Number(url.port);
    if (!url.port || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new SandboxError("INVALID_REQUEST", `TCP endpoint needs a port: ${endpoint}`);
    }
    return { kind: "tcp", host: url.hostname.replace(/^\[|\]$/g, ""), port };
  }
  const match = /^(.+):(\d+)$/.exec(value);
  if (match) {
    const port = Number(match[2]);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { kind: "tcp", host: match[1], port };
    }
  }
  throw new SandboxError("INVALID_REQUEST", `unsupported endpoint: ${endpoint}`);
}

function encodeFrame(body: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(body), "utf8");
  if (json.length > MAX_FRAME_BYTES) {
    throw new SandboxError("INVALID_REQUEST", `request of ${json.length} bytes exceeds frame limit ${MAX_FRAME_BYTES}`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(json.length, 0);
  return Buffer.concat([header, json]);
}

export function connect(endpoint: ParsedEndpoint): net.Socket {
  return endpoint.kind === "unix"
    ? net.createConnection({ path: endpoint.path })
    : net.createConnection({ host: endpoint.host, port: endpoint.port });
}

/** One request per connection: connect, send one frame, read one frame, close. */
export async function callDaemon(
  endpointString: string,
  op: string,
  payload: unknown,
  token: string | undefined,
  timeoutMs: number,
): Promise<WireResponse> {
  const endpoint = parseEndpoint(endpointString);
  const reqId = randomUUID();
  const request: WireRequest = { reqId, op, payload };
  if (token) {
    request.token = token;
  }
  const frame = encodeFrame(request);

  return await new Promise<WireResponse>((resolve, reject) => {
    const socket = connect(endpoint);
    let settled = false;
    let buffer = Buffer.alloc(0);

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      fn();
    };

    socket.setTimeout(timeoutMs, () => {
      finish(() => reject(new SandboxError("TIMEOUT", `${op} timed out after ${timeoutMs} ms`, reqId)));
    });

    socket.on("connect", () => {
      socket.write(frame);
    });

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0);
      if (length === 0 || length > MAX_FRAME_BYTES) {
        finish(() => reject(new SandboxError("IO_ERROR", `invalid response frame length ${length}`, reqId)));
        return;
      }
      if (buffer.length < 4 + length) return;
      let response: WireResponse;
      try {
        response = JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")) as WireResponse;
      } catch (err) {
        finish(() => reject(new SandboxError("IO_ERROR", `invalid response JSON: ${String(err)}`, reqId)));
        return;
      }
      finish(() => resolve(response));
    });

    socket.on("error", (err: NodeJS.ErrnoException) => {
      const detail = err.code ? `${err.code}: ${err.message}` : err.message;
      finish(() => reject(new SandboxError("CONNECTION_ERROR", `cannot reach sandboxd at ${endpointString}: ${detail}`, reqId)));
    });

    socket.on("end", () => {
      if (!settled) {
        finish(() => reject(new SandboxError("IO_ERROR", "daemon closed the connection before a full response", reqId)));
      }
    });
  }).then((response) => {
    if (response.reqId !== reqId) {
      throw new SandboxError("IO_ERROR", "daemon response reqId does not match request", reqId);
    }
    if (!response.ok) {
      throw new SandboxError(response.error?.code ?? "INTERNAL", response.error?.message ?? "unknown daemon error", reqId);
    }
    return response;
  });
}
