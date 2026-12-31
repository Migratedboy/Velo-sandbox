import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import net from "node:net";
import test from "node:test";

interface WireRequest {
  reqId: string;
  op: string;
  payload?: Record<string, unknown>;
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function runCli(args: string[]): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, SANDBOX_ENGINE_TOKEN: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function startMock(handler: (req: WireRequest) => unknown): Promise<{
  endpoint: string;
  requests: WireRequest[];
  close: () => Promise<void>;
}> {
  const requests: WireRequest[] = [];
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 4 + length) return;
      const req = JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")) as WireRequest;
      requests.push(req);
      const payload = handler(req);
      const body = Buffer.from(JSON.stringify({ reqId: req.reqId, ok: true, payload }), "utf8");
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length, 0);
      socket.end(Buffer.concat([header, body]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  return {
    endpoint: `tcp://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const runPayload = {
  sandboxId: "sb-cli",
  stdout: "hi\n",
  stderr: "",
  exitCode: 0,
  durationMs: 1,
  timedOut: false,
  truncated: false,
  warmHit: false,
  warnings: [],
  fileDiffs: [{ path: "a.txt", change: "added", size: 2, content: "hi" }],
};

test("sb run --json discards by default and reports the run", async () => {
  const mock = await startMock((req) => {
    if (req.op === "RUN") return runPayload;
    if (req.op === "KILL") return { sandboxId: "sb-cli", killed: true };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const result = await runCli([
      "run",
      "--endpoint",
      mock.endpoint,
      "--workspace",
      "/tmp/ws",
      "--runtime",
      "bash",
      "--json",
      "echo hi",
    ]);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as { run: typeof runPayload; commit: null };
    assert.equal(parsed.run.stdout, "hi\n");
    assert.equal(parsed.run.fileDiffs[0].path, "a.txt");
    assert.equal(parsed.commit, null);
    assert.deepEqual(
      mock.requests.map((r) => r.op),
      ["RUN", "KILL"],
    );
    const payload = mock.requests[0].payload;
    assert.equal(payload?.workspace, "/tmp/ws");
    assert.equal(payload?.runtime, "bash");
    assert.equal(payload?.code, "echo hi");
    assert.equal(payload?.token, undefined);
  } finally {
    await mock.close();
  }
});

test("sb run --commit prints code output and commits changes", async () => {
  const mock = await startMock((req) => {
    if (req.op === "RUN") return runPayload;
    if (req.op === "COMMIT") return { sandboxId: "sb-cli", files: runPayload.fileDiffs };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const result = await runCli([
      "run",
      "--endpoint",
      mock.endpoint,
      "--workspace",
      "/tmp/ws",
      "--runtime",
      "bash",
      "--commit",
      "-c",
      "echo hi",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "hi\n");
    assert.match(result.stderr, /\[sb\] 1 change: added a\.txt \(committed\)/);
    assert.deepEqual(
      mock.requests.map((r) => r.op),
      ["RUN", "COMMIT"],
    );
    assert.equal(mock.requests[1].payload?.sandboxId, "sb-cli");
  } finally {
    await mock.close();
  }
});

test("sb ping calls PING and sb run forwards the exit code", async () => {
  const mock = await startMock((req) => {
    if (req.op === "PING") return { pong: true, version: "test" };
    if (req.op === "RUN") return { ...runPayload, stdout: "", fileDiffs: [], exitCode: 7 };
    if (req.op === "KILL") return { sandboxId: "sb-cli", killed: true };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const ping = await runCli(["ping", "--endpoint", mock.endpoint]);
    assert.equal(ping.code, 0, ping.stderr);
    assert.equal((JSON.parse(ping.stdout) as { pong: boolean }).pong, true);

    const run = await runCli([
      "run",
      "--endpoint",
      mock.endpoint,
      "--workspace",
      "/tmp/ws",
      "--runtime",
      "bash",
      "--quiet",
      "exit 7",
    ]);
    assert.equal(run.code, 7);
    assert.equal(run.stderr, "");
  } finally {
    await mock.close();
  }
});
