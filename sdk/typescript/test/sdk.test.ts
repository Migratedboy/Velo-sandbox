import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

import { Sandbox, SandboxError } from "../src/index.js";

interface MockRequest {
  reqId: string;
  op: string;
  payload?: unknown;
  token?: string;
}

interface MockResponse {
  reqId: string;
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string };
}

type Handler = (req: MockRequest, index: number) => MockResponse | Promise<MockResponse>;

function ok(req: MockRequest, payload: unknown): MockResponse {
  return { reqId: req.reqId, ok: true, payload };
}

async function startMock(handler: Handler) {
  const requests: MockRequest[] = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0);
      if (length === 0 || length > (16 << 20)) {
        socket.destroy();
        return;
      }
      if (buffer.length < 4 + length) return;
      const req = JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")) as MockRequest;
      buffer = buffer.subarray(4 + length);
      requests.push(req);
      Promise.resolve(handler(req, requests.length - 1))
        .then((resp) => {
          const body = Buffer.from(JSON.stringify(resp), "utf8");
          const head = Buffer.allocUnsafe(4);
          head.writeUInt32BE(body.length, 0);
          socket.end(Buffer.concat([head, body]));
        })
        .catch(() => socket.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("mock server has no TCP port");
  }
  return {
    endpoint: `tcp://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test("run returns stdout and diffs, then kill discards the sandbox", async () => {
  const mock = await startMock((req) => {
    if (req.op === "RUN") {
      const p = req.payload as Record<string, unknown>;
      const second = Boolean(p.sandboxId);
      return ok(req, {
        sandboxId: "sb_test1",
        stdout: second ? "next\n" : "hello\n",
        stderr: "",
        exitCode: 0,
        durationMs: second ? 1.75 : 2.25,
        timedOut: false,
        truncated: false,
        warmHit: second,
        warnings: [],
        fileDiffs: second ? [] : [{ path: "out.txt", change: "added", size: 2, content: "hi" }],
      });
    }
    if (req.op === "KILL") {
      return ok(req, { sandboxId: "sb_test1", killed: true });
    }
    throw new Error(`unexpected op ${req.op}`);
  });

  try {
    const sb = new Sandbox({ workspace: "/tmp/ws", endpoint: mock.endpoint, token: "secret" });

    const first = await sb.run("console.log('hello')");
    assert.equal(first.stdout, "hello\n");
    assert.equal(first.durationMs, 2.25);
    assert.equal(first.warmHit, false);
    assert.deepEqual(first.fileDiffs, [{ path: "out.txt", change: "added", size: 2, content: "hi" }]);
    assert.equal(sb.id, "sb_test1");

    const second = await sb.run("console.log('next')");
    assert.equal(second.stdout, "next\n");
    assert.equal(second.warmHit, true);

    await sb.kill();
    await sb.kill(); // idempotent: no extra KILL request
    assert.equal(sb.id, undefined);

    assert.deepEqual(
      mock.requests.map((r) => r.op),
      ["RUN", "RUN", "KILL"],
    );
    assert.equal(mock.requests[0].token, "secret");

    const p0 = mock.requests[0].payload as Record<string, unknown>;
    assert.equal(p0.workspace, "/tmp/ws");
    assert.equal(p0.runtime, "node");
    assert.equal(p0.cwd, ".");
    assert.equal(p0.code, "console.log('hello')");
    assert.equal("sandboxId" in p0, false);
    assert.equal("maxMemoryMiB" in p0, false);
    assert.equal("maxCpuCores" in p0, false);

    const p1 = mock.requests[1].payload as Record<string, unknown>;
    assert.equal(p1.sandboxId, "sb_test1");
    assert.equal("workspace" in p1, false);
    assert.equal(p1.code, "console.log('next')");

    const kill = mock.requests[2].payload as Record<string, unknown>;
    assert.equal(kill.sandboxId, "sb_test1");
  } finally {
    await mock.close();
  }
});

test("forwards defaults/options and supports diff plus commit", async () => {
  const files = [{ path: "pkg/out.py", change: "modified", size: 5, content: "print" }];
  const mock = await startMock((req) => {
    switch (req.op) {
      case "RUN":
        return ok(req, {
          sandboxId: "sb_test2",
          stdout: "ok\n",
          stderr: "",
          exitCode: 0,
          durationMs: 4.5,
          timedOut: false,
          truncated: false,
          warmHit: false,
          warnings: ["test warning"],
          fileDiffs: files,
        });
      case "GET_DIFF":
        return ok(req, { sandboxId: "sb_test2", files });
      case "COMMIT":
        return ok(req, { sandboxId: "sb_test2", files });
      default:
        throw new Error(`unexpected op ${req.op}`);
    }
  });

  try {
    const sb = new Sandbox({
      workspace: "/tmp/project",
      endpoint: mock.endpoint,
      runtime: "python",
      cwd: "pkg",
      timeoutMs: 9000,
      maxMemoryMiB: 512,
      maxCpuCores: 1.0,
    });

    const result = await sb.run({ code: "print('ok')", maxMemoryMiB: 768 });
    assert.deepEqual(result.warnings, ["test warning"]);
    const p = mock.requests[0].payload as Record<string, unknown>;
    assert.equal(p.runtime, "python");
    assert.equal(p.cwd, "pkg");
    assert.equal(p.timeoutMs, 9000);
    assert.equal(p.maxMemoryMiB, 768);
    assert.equal(p.maxCpuCores, 1);
    assert.equal(p.workspace, "/tmp/project");

    const diff = await sb.diff();
    assert.equal(diff.sandboxId, "sb_test2");
    assert.deepEqual(diff.files, files);
    const diffPayload = mock.requests[1].payload as Record<string, unknown>;
    assert.equal(diffPayload.sandboxId, "sb_test2");

    const committed = await sb.commit();
    assert.deepEqual(committed.files, files);
    assert.equal(sb.id, undefined);
    assert.deepEqual(
      mock.requests.map((r) => r.op),
      ["RUN", "GET_DIFF", "COMMIT"],
    );

    await assert.rejects(
      () => sb.diff(),
      (err: unknown) => err instanceof SandboxError && err.code === "INVALID_REQUEST",
    );
  } finally {
    await mock.close();
  }
});

test("maps daemon errors to SandboxError", async () => {
  const mock = await startMock((req) => ({
    reqId: req.reqId,
    ok: false,
    error: { code: "SANDBOX_SETUP", message: "landlock: permission denied" },
  }));

  try {
    const sb = new Sandbox({ workspace: "/tmp/ws", endpoint: mock.endpoint, requestTimeoutMs: 2000 });
    await assert.rejects(
      () => sb.run("console.log('x')"),
      (err: unknown) => {
        assert.ok(err instanceof SandboxError);
        assert.equal(err.code, "SANDBOX_SETUP");
        assert.match(err.message, /landlock/);
        assert.ok(err.requestId);
        return true;
      },
    );
    assert.equal(sb.id, undefined);
  } finally {
    await mock.close();
  }
});

test("forwards volumes, secrets, and networkAllow in run payload", async () => {
  const mock = await startMock((req) => {
    if (req.op === "RUN") {
      return ok(req, {
        sandboxId: "sb_vol",
        stdout: "",
        stderr: "",
        exitCode: 0,
        durationMs: 1,
        timedOut: false,
        truncated: false,
        warmHit: false,
        warnings: [],
        fileDiffs: [],
      });
    }
    if (req.op === "KILL") {
      return ok(req, { sandboxId: "sb_vol", killed: true });
    }
    throw new Error(`unexpected op ${req.op}`);
  });

  try {
    const sb = new Sandbox({ workspace: "/tmp/ws", endpoint: mock.endpoint });
    await sb.run("echo hi", {
      volumes: [{ hostPath: "/host/dir", sandboxPath: "vol", readOnly: false }],
      secrets: ["API_KEY"],
      networkAllow: ["example.com:443"],
    });
    await sb.kill();
    const p = mock.requests[0].payload as Record<string, unknown>;
    assert.deepEqual(p.volumes, [{ hostPath: "/host/dir", sandboxPath: "vol", readOnly: false }]);
    assert.deepEqual(p.secrets, ["API_KEY"]);
    assert.deepEqual(p.networkAllow, ["example.com:443"]);
  } finally {
    await mock.close();
  }
});

test("runStream accumulates output, fires callbacks, and forwards options", async () => {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 4 + length) return;
      const req = JSON.parse(buffer.subarray(4, 4 + length).toString("utf8"));
      buffer = buffer.subarray(4 + length);
      const p = req.payload as Record<string, unknown>;
      assert.deepEqual(p.volumes, [{ hostPath: "/h", sandboxPath: "v" }]);
      assert.deepEqual(p.secrets, ["S"]);
      assert.deepEqual(p.networkAllow, ["h:80"]);
      // send stdout, stderr, done frames
      const writeFrame = (obj: unknown) => {
        const body = Buffer.from(JSON.stringify({ reqId: req.reqId, ok: true, payload: obj }), "utf8");
        const head = Buffer.allocUnsafe(4);
        head.writeUInt32BE(body.length, 0);
        socket.write(Buffer.concat([head, body]));
      };
      writeFrame({ type: "stdout", data: "out1" });
      writeFrame({ type: "stderr", data: "err1" });
      writeFrame({ type: "stdout", data: "out2" });
      writeFrame({ type: "done", sandboxId: "sb_stream", exitCode: 0, durationMs: 5, timedOut: false, truncated: false, warmHit: true, warnings: [], fileDiffs: [] });
      socket.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const endpoint = `tcp://127.0.0.1:${address.port}`;

  try {
    const sb = new Sandbox({ workspace: "/tmp/ws", endpoint });
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const result = await sb.runStream("echo hi", {
      volumes: [{ hostPath: "/h", sandboxPath: "v" }],
      secrets: ["S"],
      networkAllow: ["h:80"],
      onStdout: (d) => stdoutChunks.push(d),
      onStderr: (d) => stderrChunks.push(d),
    });
    assert.equal(result.stdout, "out1out2");
    assert.equal(result.stderr, "err1");
    assert.deepEqual(stdoutChunks, ["out1", "out2"]);
    assert.deepEqual(stderrChunks, ["err1"]);
    assert.equal(result.sandboxId, "sb_stream");
    assert.equal(result.warmHit, true);
  } finally {
    server.close();
  }
});

test("maps Windows drive and WSL UNC workspace and volume paths for a WSL2 daemon",
  { skip: process.platform !== "win32" },
  async () => {
    const mock = await startMock((req) => {
      if (req.op === "RUN") {
        return ok(req, {
          sandboxId: "sb_win",
          stdout: "",
          stderr: "",
          exitCode: 0,
          durationMs: 1,
          timedOut: false,
          truncated: false,
          warmHit: false,
          warnings: [],
          fileDiffs: [],
        });
      }
      if (req.op === "KILL") {
        return ok(req, { sandboxId: "sb_win", killed: true });
      }
      throw new Error(`unexpected op ${req.op}`);
    });

    try {
      const drive = new Sandbox({ workspace: "D:\\proj\\app", endpoint: mock.endpoint });
      await drive.run("console.log('x')");
      await drive.kill();
      assert.equal((mock.requests[0].payload as Record<string, unknown>).workspace, "/mnt/d/proj/app");

      const unc = new Sandbox({
        workspace: "\\\\wsl.localhost\\Ubuntu\\home\\me\\proj",
        endpoint: mock.endpoint,
      });
      await unc.run("console.log('x')");
      await unc.kill();
      assert.equal((mock.requests[2].payload as Record<string, unknown>).workspace, "/home/me/proj");

      const vol = new Sandbox({ workspace: "D:\\proj\\app", endpoint: mock.endpoint });
      await vol.run("console.log('x')", {
        volumes: [{ hostPath: "D:\\data", sandboxPath: "data" }, { hostPath: "/already/posix", sandboxPath: "posix" }],
      });
      await vol.kill();
      assert.deepEqual((mock.requests[4].payload as Record<string, unknown>).volumes, [
        { hostPath: "/mnt/d/data", sandboxPath: "data" },
        { hostPath: "/already/posix", sandboxPath: "posix" },
      ]);
    } finally {
      await mock.close();
    }
  },
);
