import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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

type Handler = (req: WireRequest) => {
  payload?: Record<string, unknown>;
  stream?: Array<Record<string, unknown>>;
  error?: { code: string; message: string };
};

function writeFrame(socket: net.Socket, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  socket.write(Buffer.concat([header, body]));
}

async function startMock(handler: Handler): Promise<{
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
      buffer = buffer.subarray(4 + length);
      requests.push(req);
      const out = handler(req);
      if (out.stream) {
        for (const payload of out.stream) writeFrame(socket, { reqId: req.reqId, ok: true, payload });
        socket.end();
      } else if (out.error) {
        writeFrame(socket, { reqId: req.reqId, ok: false, error: out.error });
        socket.end();
      } else if (req.op === "RUN_STREAM") {
        const payload = out.payload ?? {};
        const sandboxId = String(payload.sandboxId ?? "sb-stream");
        const frames: Array<Record<string, unknown>> = [{ type: "started", data: sandboxId }];
        if (typeof payload.stdout === "string" && payload.stdout.length > 0) {
          frames.push({ type: "stdout", data: payload.stdout });
        }
        if (typeof payload.stderr === "string" && payload.stderr.length > 0) {
          frames.push({ type: "stderr", data: payload.stderr });
        }
        frames.push({ type: "done", ...payload, sandboxId });
        for (const frame of frames) writeFrame(socket, { reqId: req.reqId, ok: true, payload: frame });
        socket.end();
      } else {
        writeFrame(socket, { reqId: req.reqId, ok: true, payload: out.payload ?? {} });
        socket.end();
      }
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

function makeWorkspace(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-test-cli-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

function runPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sandboxId: "sb-test",
    stdout: "",
    stderr: "",
    exitCode: 0,
    durationMs: 2,
    timedOut: false,
    truncated: false,
    warmHit: false,
    warnings: [],
    fileDiffs: [],
    ...overrides,
  };
}

test("sb test help and basic argument errors", async () => {
  const help = await runCli(["test", "--help"]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /--shards/);
  assert.match(help.stdout, /--reporter/);
  assert.match(help.stdout, /--max-parallel/);

  const missing = await runCli(["test"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /no command given/);

  const commit = await runCli(["test", "--commit", "node", "--test"]);
  assert.equal(commit.code, 2);
  assert.match(commit.stderr, /--commit.*never commit/);

  const badShards = await runCli(["test", "--shards", "0", "--", "node", "--test"]);
  assert.equal(badShards.code, 2);
  assert.match(badShards.stderr, /--shards/);

  const reserved = await runCli(["test", "--env", "SB_SHARD_INDEX=1", "--", "node", "--test"]);
  assert.equal(reserved.code, 2);
  assert.match(reserved.stderr, /reserved/);

  const badFiles = await runCli(["test", "--files", "../x/*.js", "--", "node", "--test"]);
  assert.equal(badFiles.code, 2);
  assert.match(badFiles.stderr, /\.\./);

  const unknown = await runCli(["test", "--nope", "node", "--test"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown option: --nope/);

  for (const combo of [["--only-failed", "x.json", "--no-targets"], ["--only-failed", "x.json", "--files", "*.test.js"]]) {
    const result = await runCli(["test", ...combo, "--", "node", "--test"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--only-failed cannot be combined with/);
  }
});

test("sb test --dry-run prints the plan and --plan-json writes it", async () => {
  const workspace = makeWorkspace({
    "test/a.test.js": "",
    "test/b.test.js": "",
    "test/c.test.js": "",
  });
  const planFile = path.join(workspace, "plan.json");
  try {
    const result = await runCli([
      "test",
      "-w",
      workspace,
      "--shards",
      "2",
      "--dry-run",
      "--plan-json",
      planFile,
      "--",
      "node",
      "--test",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /shard 1\/2: test\/a\.test\.js test\/c\.test\.js/);
    assert.match(result.stdout, /shard 2\/2: test\/b\.test\.js/);
    const doc = JSON.parse(fs.readFileSync(planFile, "utf8")) as {
      schemaVersion: number;
      shards: number;
      targets: string[];
      plans: Array<{ targets: string[] }>;
    };
    assert.equal(doc.schemaVersion, 1);
    assert.equal(doc.shards, 2);
    assert.deepEqual(doc.targets, ["test/a.test.js", "test/b.test.js", "test/c.test.js"]);
    assert.deepEqual(doc.plans.map((plan) => plan.targets), [["test/a.test.js", "test/c.test.js"], ["test/b.test.js"]]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
  const empty = makeWorkspace({ "README.md": "x" });
  try {
    const noTargets = await runCli([
      "test",
      "-w",
      empty,
      "--shards",
      "2",
      "--no-targets",
      "--dry-run",
      "--",
      "bash",
      "-c",
      "true",
    ]);
    assert.equal(noTargets.code, 0, noTargets.stderr);
    assert.match(noTargets.stdout, /shard 1\/2: \(no targets; runs command as-is\)/);
    assert.match(noTargets.stdout, /shard 2\/2: \(no targets; runs command as-is\)/);
    assert.doesNotMatch(noTargets.stdout, /skipped/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("sb test runs shards through the daemon and prints clean JSON", async () => {
  const workspace = makeWorkspace({
    "test/a.test.js": "",
    "test/b.test.js": "",
    "test/c.test.js": "",
    "test/d.test.js": "",
  });
  const mock = await startMock((req) => {
    if (req.op === "RUN" || req.op === "RUN_STREAM") {
      const env = (req.payload?.env ?? {}) as Record<string, string>;
      return { payload: runPayload({ sandboxId: `sb-${env.SB_SHARD_INDEX}`, stdout: `out-${env.SB_SHARD_INDEX}` }) };
    }
    if (req.op === "KILL") return { payload: { sandboxId: req.payload?.sandboxId, killed: true } };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const result = await runCli([
      "test",
      "-w",
      workspace,
      "--endpoint",
      mock.endpoint,
      "--reporter",
      "json",
      "--shards",
      "2",
      "--env",
      "FOO=bar",
      "--",
      "node",
      "--test",
    ]);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout) as {
      schemaVersion: number;
      ok: boolean;
      exitCode: number;
      shards: number;
      targets: string[];
      command: string[];
      shardResults: Array<{
        index: number;
        targets: string[];
        resolvedCommand: string[];
        stdout: string;
        skipped: boolean;
      }>;
    };
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.ok, true);
    assert.equal(report.exitCode, 0);
    assert.equal(report.shards, 2);
    assert.deepEqual(report.command, ["node", "--test"]);
    assert.equal(report.shardResults[0].stdout, "out-0");
    assert.equal(report.shardResults[1].stdout, "out-1");
    assert.deepEqual(report.shardResults[0].targets, ["test/a.test.js", "test/c.test.js"]);
    assert.deepEqual(report.shardResults[1].targets, ["test/b.test.js", "test/d.test.js"]);
    assert.deepEqual(report.shardResults[0].resolvedCommand, [
      "node",
      "--test",
      "test/a.test.js",
      "test/c.test.js",
    ]);
    const runRequests = mock.requests.filter((request) => request.op === "RUN_STREAM");
    assert.equal(runRequests.length, 2);
    assert.equal(mock.requests.filter((request) => request.op === "KILL").length, 2);
    for (const request of runRequests) {
      const payload = request.payload ?? {};
      const env = payload.env as Record<string, string>;
      assert.equal(env.FOO, "bar");
      assert.ok(["0", "1"].includes(env.SB_SHARD_INDEX));
      assert.equal(env.SB_SHARD_TOTAL, "2");
      assert.match(env.SB_TEST_TARGETS, /test\/[a-d]\.test\.js/);
      const code = String(payload.code ?? "");
      assert.match(code, /spawnSync/);
      assert.ok(code.includes(env.SB_TEST_TARGETS.split("\n")[0]));
    }
  } finally {
    await mock.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("sb test returns exit 1 for a failed shard and writes junit and summary json", async () => {
  const workspace = makeWorkspace({
    "test/a.test.js": "",
    "test/b.test.js": "",
  });
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-test-out-"));
  const junitFile = path.join(outDir, "junit.xml");
  const summaryFile = path.join(outDir, "summary.json");
  const mock = await startMock((req) => {
    if (req.op === "RUN" || req.op === "RUN_STREAM") {
      const env = (req.payload?.env ?? {}) as Record<string, string>;
      const failed = env.SB_SHARD_INDEX === "1";
      return {
        payload: runPayload({
          sandboxId: `sb-${env.SB_SHARD_INDEX}`,
          exitCode: failed ? 1 : 0,
          stderr: failed ? "test failed <bad> &" : "",
        }),
      };
    }
    if (req.op === "KILL") return { payload: { sandboxId: req.payload?.sandboxId, killed: true } };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const result = await runCli([
      "test",
      "-w",
      workspace,
      "--endpoint",
      mock.endpoint,
      "--shards",
      "2",
      "--reporter",
      "junit",
      "--output",
      junitFile,
      "--summary-json",
      summaryFile,
      "--",
      "node",
      "--test",
    ]);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(result.stdout, "");
    const xml = fs.readFileSync(junitFile, "utf8");
    assert.match(xml, /<testsuites name="sandbox-engine" tests="2" failures="1" skipped="0"/);
    assert.match(xml, /test failed &lt;bad&gt; &amp;/);
    const summary = JSON.parse(fs.readFileSync(summaryFile, "utf8")) as { ok: boolean; exitCode: number };
    assert.equal(summary.ok, false);
    assert.equal(summary.exitCode, 1);
  } finally {
    await mock.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("sb test --no-targets keeps the command unchanged and --shell quotes args", async () => {
  const workspace = makeWorkspace({ "README.md": "x" });
  const mock = await startMock((req) => {
    if (req.op === "RUN" || req.op === "RUN_STREAM") return { payload: runPayload({ sandboxId: "sb-1" }) };
    if (req.op === "KILL") return { payload: { sandboxId: req.payload?.sandboxId, killed: true } };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const noTargets = await runCli([
      "test",
      "-w",
      workspace,
      "--endpoint",
      mock.endpoint,
      "--reporter",
      "json",
      "--no-targets",
      "--",
      "bash",
      "-c",
      "echo custom",
    ]);
    assert.equal(noTargets.code, 0, noTargets.stderr);
    const report = JSON.parse(noTargets.stdout) as { targets: string[]; shardResults: Array<{ resolvedCommand: string[] }> };
    assert.deepEqual(report.targets, []);
    assert.deepEqual(report.shardResults[0].resolvedCommand, ["bash", "-c", "echo custom"]);
    const run = mock.requests.find((request) => request.op === "RUN_STREAM");
    const code = String(run?.payload?.code ?? "");
    assert.match(code, /echo custom/);

    mock.requests.length = 0;
    const shell = await runCli([
      "test",
      "-w",
      workspace,
      "--endpoint",
      mock.endpoint,
      "--reporter",
      "json",
      "--no-targets",
      "--shell",
      "--",
      "echo",
      "a b",
    ]);
    assert.equal(shell.code, 0, shell.stderr);
    const shellReport = JSON.parse(shell.stdout) as { shardResults: Array<{ resolvedCommand: string[] }> };
    assert.equal(shellReport.shardResults[0].resolvedCommand[0], "/bin/sh");
    assert.equal(shellReport.shardResults[0].resolvedCommand[2], "'echo' 'a b'");
    const shellRun = mock.requests.find((request) => request.op === "RUN_STREAM");
    assert.match(String(shellRun?.payload?.code ?? ""), /\/bin\/sh/);
  } finally {
    await mock.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("sb test --only-failed runs only targets from failed shards in a prior report", async () => {
  const workspace = makeWorkspace({
    "test/a.test.js": "",
    "test/b.test.js": "",
    "test/c.test.js": "",
    "test/d.test.js": "",
  });
  const priorFile = path.join(workspace, "prior.json");
  fs.writeFileSync(
    priorFile,
    JSON.stringify({
      schemaVersion: 1,
      ok: false,
      exitCode: 1,
      durationMs: 10,
      workspace: path.resolve(workspace),
      runtime: "node",
      cwd: ".",
      shards: 2,
      command: ["node", "--test"],
      targets: ["test/a.test.js", "test/b.test.js", "test/c.test.js", "test/d.test.js"],
      shardResults: [
        {
          index: 0,
          total: 2,
          targets: ["test/a.test.js", "test/c.test.js"],
          resolvedCommand: [],
          skipped: false,
          cancelled: false,
          ok: true,
          exitCode: 0,
          durationMs: 1,
          timedOut: false,
          truncated: false,
          warmHit: false,
          stdout: "",
          stderr: "",
          warnings: [],
          fileDiffs: [],
        },
        {
          index: 1,
          total: 2,
          targets: ["test/b.test.js", "test/d.test.js"],
          resolvedCommand: [],
          skipped: false,
          cancelled: false,
          ok: false,
          exitCode: 1,
          durationMs: 1,
          timedOut: false,
          truncated: false,
          warmHit: false,
          stdout: "",
          stderr: "failed",
          warnings: [],
          fileDiffs: [],
        },
      ],
    }),
  );
  const mock = await startMock((req) => {
    if (req.op === "RUN" || req.op === "RUN_STREAM") return { payload: runPayload({ sandboxId: "sb-1" }) };
    if (req.op === "KILL") return { payload: { sandboxId: req.payload?.sandboxId, killed: true } };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const result = await runCli([
      "test",
      "-w",
      workspace,
      "--endpoint",
      mock.endpoint,
      "--reporter",
      "json",
      "--only-failed",
      priorFile,
      "--",
      "node",
      "--test",
    ]);
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout) as { shards: number; targets: string[] };
    assert.equal(report.shards, 1);
    assert.deepEqual(report.targets, ["test/b.test.js", "test/d.test.js"]);
    const runRequests = mock.requests.filter((request) => request.op === "RUN_STREAM");
    assert.equal(runRequests.length, 1);
    const code = String(runRequests[0].payload?.code ?? "");
    assert.ok(code.includes("test/b.test.js"));
    assert.ok(code.includes("test/d.test.js"));
  } finally {
    await mock.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("JSON mode keeps stdout clean and reports infra errors and truncation on stderr", async () => {
  const workspace = makeWorkspace({
    "test/a.test.js": "",
    "test/b.test.js": "",
  });
  const okMock = await startMock((req) => {
    if (req.op === "RUN_STREAM") return { payload: runPayload({ truncated: true, stdout: "xxxx" }) };
    if (req.op === "KILL") return { payload: { sandboxId: req.payload?.sandboxId, killed: true } };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const result = await runCli([
      "test",
      "-w",
      workspace,
      "--endpoint",
      okMock.endpoint,
      "--reporter",
      "json",
      "--",
      "node",
      "--test",
    ]);
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout) as { shardResults: Array<{ truncated: boolean }> };
    assert.equal(report.shardResults[0].truncated, true);
    assert.match(result.stderr, /\[sb test\] warning: output truncated in 1 shard/);
  } finally {
    await okMock.close();
  }
  const errMock = await startMock((req) => {
    if (req.op === "RUN_STREAM") {
      const env = (req.payload?.env ?? {}) as Record<string, string>;
      if (env.SB_SHARD_INDEX === "1") return { error: { code: "SANDBOX_SETUP", message: "no runtime" } };
      return { payload: runPayload({ sandboxId: `sb-${env.SB_SHARD_INDEX}` }) };
    }
    if (req.op === "KILL") return { payload: { sandboxId: req.payload?.sandboxId, killed: true } };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const result = await runCli([
      "test",
      "-w",
      workspace,
      "--endpoint",
      errMock.endpoint,
      "--reporter",
      "json",
      "--shards",
      "2",
      "--",
      "node",
      "--test",
    ]);
    assert.equal(result.code, 2, result.stderr);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      exitCode: number;
      shardResults: Array<{ error?: { code: string } }>;
    };
    assert.equal(report.ok, false);
    assert.equal(report.exitCode, 2);
    assert.equal(report.shardResults[1].error?.code, "SANDBOX_SETUP");
    assert.match(result.stderr, /\[sb test\] shard 2\/2 error \(SANDBOX_SETUP\): no runtime/);
  } finally {
    await errMock.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("sb test text mode streams prefixed shard output", async () => {
  const workspace = makeWorkspace({
    "test/a.test.js": "",
    "test/b.test.js": "",
  });
  const mock = await startMock((req) => {
    if (req.op === "RUN_STREAM") {
      const env = (req.payload?.env ?? {}) as Record<string, string>;
      const index = env.SB_SHARD_INDEX;
      return {
        stream: [
          { type: "started", data: `sb-${index}` },
          { type: "stdout", data: `out-${index}\npartial-${index}` },
          { type: "stderr", data: `err-${index}\n` },
          {
            type: "done",
            sandboxId: `sb-${index}`,
            exitCode: 0,
            durationMs: 1,
            timedOut: false,
            truncated: false,
            warmHit: false,
            warnings: [],
            fileDiffs: [],
          },
        ],
      };
    }
    if (req.op === "KILL") return { payload: { sandboxId: req.payload?.sandboxId, killed: true } };
    throw new Error(`unexpected op ${req.op}`);
  });
  try {
    const result = await runCli([
      "test",
      "-w",
      workspace,
      "--endpoint",
      mock.endpoint,
      "--shards",
      "2",
      "--",
      "node",
      "--test",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /\[shard 1\/2\] err-0/);
    assert.match(result.stderr, /\[shard 2\/2\] err-1/);
    assert.match(result.stdout, /\[shard 1\/2\] out-0/);
    assert.match(result.stdout, /\[shard 2\/2\] out-1/);
    assert.match(result.stdout, /\[shard 1\/2\] partial-0\n/);
    assert.match(result.stdout, /\[shard 2\/2\] partial-1\n/);
    assert.match(result.stdout, /\[sb test\] 2 shards: 2 passed, 0 failed/);
  } finally {
    await mock.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
