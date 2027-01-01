import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SandboxError } from "../src/errors.js";
import { commitTool } from "../src/mcp/tools/commit.js";
import { diffTool } from "../src/mcp/tools/diff.js";
import { killTool } from "../src/mcp/tools/kill.js";
import { listTool } from "../src/mcp/tools/list.js";
import { pingTool } from "../src/mcp/tools/ping.js";
import { runTool } from "../src/mcp/tools/run.js";
import { defaultPing, makeContext, makeExtra, makeRunResult, makeTestDaemon, makeSandboxTracking } from "./helpers/fake-sandbox.js";

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function errorPayload(result: any): { code: string; message: string; requestId?: string } {
  assert.equal(result.isError, true, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

test("sandbox_run creates a sandbox, forwards options, lists it, and reuses it", async () => {
  const root = tempDir("sb-mcp-run-");
  const volumeDir = path.join(root, "data");
  fs.mkdirSync(volumeDir);
  try {
    const { context, tracking, sessions } = makeContext({
      root,
      policy: { allowNetwork: true, allowVolume: true },
    });
    const result = await runTool(
      context,
      {
        code: "console.log('hi')",
        cwd: "sub",
        timeoutMs: 2000,
        maxMemoryMiB: 128,
        maxCpuCores: 0.5,
        env: { FOO: "bar" },
        secrets: ["API_KEY"],
        networkAllow: ["example.com:443"],
        volumes: [{ hostPath: volumeDir, sandboxPath: "data", readOnly: true }],
      },
      makeExtra(),
    );
    assert.equal(result.isError, undefined);
    const structured = result.structuredContent as any;
    assert.equal(structured.stdout, "ok\n");
    assert.equal(structured.resultTruncated, false);
    assert.match(result.content[0].type === "text" ? result.content[0].text : "", /sandbox-mcp:/);
    assert.ok(!(result.content[0].type === "text" ? result.content[0].text : "").includes('"stdout"'));
    assert.equal(tracking.created.length, 1);
    const sandbox = tracking.created[0];
    assert.equal(sandbox.workspace, root);
    assert.equal(sandbox.defaults.runtime, "node");
    assert.equal(sandbox.defaults.cwd, "sub");
    assert.equal(sandbox.runStreamCalls.length, 1);
    const call = sandbox.runStreamCalls[0];
    assert.equal(call.code, "console.log('hi')");
    assert.equal(call.timeoutMs, 2000);
    assert.equal(call.maxMemoryMiB, 128);
    assert.equal(call.maxCpuCores, 0.5);
    assert.deepEqual(call.env, { FOO: "bar" });
    assert.deepEqual(call.secrets, ["API_KEY"]);
    assert.deepEqual(call.networkAllow, ["example.com:443"]);
    assert.deepEqual(call.volumes, [{ hostPath: volumeDir, sandboxPath: "data", readOnly: true }]);

    const listed = await listTool(context, {}, makeExtra());
    const sessionsOut = (listed.structuredContent as any).sessions;
    assert.equal(sessionsOut.length, 1);
    assert.equal(sessionsOut[0].workspace, root);
    assert.equal(sessionsOut[0].runtime, "node");
    const id = structured.sandboxId as string;

    const again = await runTool(context, { sandboxId: id, code: "console.log('two')" }, makeExtra());
    assert.equal(again.isError, undefined);
    assert.equal(tracking.created.length, 1);
    assert.equal(sandbox.runStreamCalls.length, 2);
    assert.equal(sandbox.runStreamCalls[1].code, "console.log('two')");
    assert.equal(sessions.count(), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox_run command mode builds wrappers and rejects invalid combinations", async () => {
  const root = tempDir("sb-mcp-cmd-");
  try {
    const { context, tracking } = makeContext({ root });
    const argvRun = await runTool(context, { command: ["node", "-e", "console.log(1)"], runtime: "node" }, makeExtra());
    assert.equal(argvRun.isError, undefined);
    const code1 = tracking.created[0].runStreamCalls[0].code;
    assert.match(code1, /spawnSync/);
    assert.match(code1, /"node"/);
    assert.match(code1, /"console\.log\(1\)"/);

    const stringRun = await runTool(context, { command: `node -e "console.log('hi')"` }, makeExtra());
    assert.equal(stringRun.isError, undefined);
    const code2 = tracking.created[1].runStreamCalls[0].code;
    assert.match(code2, /console\.log\('hi'\)/);

    const shellRun = await runTool(context, { command: "echo hi | cat", shell: true }, makeExtra());
    assert.equal(shellRun.isError, undefined);
    const code3 = tracking.created[2].runStreamCalls[0].code;
    assert.match(code3, /"\/bin\/sh"/);
    assert.match(code3, /"echo hi \| cat"/);

    const id1 = (argvRun.structuredContent as any).sandboxId as string;
    const existing = await runTool(context, { sandboxId: id1, command: ["node", "-e", "1"] }, makeExtra());
    assert.equal(existing.isError, undefined);
    assert.equal(tracking.created.length, 3);
    assert.equal(tracking.created[0].runStreamCalls.length, 2);

    for (const args of [
      {},
      { code: "x", command: "echo hi" },
      { code: "x", shell: true },
      { command: ["echo", "hi"], shell: true },
      { command: "echo 'unterminated" },
      { code: "x", extraField: true },
      { sandboxId: id1, workspace: root, code: "x" },
      { code: 123 },
    ]) {
      const failed = await runTool(context, args, makeExtra());
      assert.equal(failed.isError, true, JSON.stringify(args));
      assert.equal(errorPayload(failed).code, "INVALID_REQUEST", JSON.stringify(args));
    }
    // Existing sandbox runtime is used for command mode when runtime is omitted.
    const pyTracking = makeSandboxTracking();
    const py = makeContext({ root, factory: pyTracking.factory });
    const first = await runTool(py.context, { code: "print(1)", runtime: "python" }, makeExtra());
    assert.equal(first.isError, undefined);
    const pyId = (first.structuredContent as any).sandboxId as string;
    const second = await runTool(py.context, { sandboxId: pyId, command: ["python3", "-c", "print(2)"] }, makeExtra());
    assert.equal(second.isError, undefined);
    assert.match(pyTracking.created[0].runStreamCalls[1].code, /import subprocess/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox_run enforces policy and ownership", async () => {
  const root = tempDir("sb-mcp-pol-");
  const outside = tempDir("sb-mcp-pol-out-");
  try {
    const { context, tracking } = makeContext({ root });
    const net = await runTool(context, { code: "x", networkAllow: ["example.com:443"] }, makeExtra());
    assert.equal(errorPayload(net).code, "POLICY_DENIED");
    const vol = await runTool(context, { code: "x", volumes: [{ hostPath: root, sandboxPath: "d" }] }, makeExtra());
    assert.equal(errorPayload(vol).code, "POLICY_DENIED");
    const outsideRun = await runTool(context, { code: "x", workspace: outside }, makeExtra());
    assert.equal(errorPayload(outsideRun).code, "POLICY_DENIED");
    const missing = await runTool(context, { code: "x", workspace: path.join(root, "nope") }, makeExtra());
    assert.equal(errorPayload(missing).code, "WORKSPACE_NOT_FOUND");
    assert.equal(tracking.created.length, 0);

    const foreign = await runTool(context, { sandboxId: "other", code: "x" }, makeExtra());
    assert.equal(errorPayload(foreign).code, "SANDBOX_NOT_OWNED");
    const foreignDiff = await diffTool(context, { sandboxId: "other" }, makeExtra());
    assert.equal(errorPayload(foreignDiff).code, "SANDBOX_NOT_OWNED");
    const foreignCommit = await commitTool(context, { sandboxId: "other" }, makeExtra());
    assert.equal(errorPayload(foreignCommit).code, "SANDBOX_NOT_OWNED");
    const foreignKill = await killTool(context, { sandboxId: "other" }, makeExtra());
    assert.equal(errorPayload(foreignKill).code, "SANDBOX_NOT_OWNED");
    assert.equal(tracking.created.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("diff, commit, kill, stale sessions, and read-only mode", async () => {
  const root = tempDir("sb-mcp-flow-");
  try {
    const { context, tracking, sessions } = makeContext({ root });
    const files = [{ path: "a.txt", change: "added" as const, kind: "file" as const, content: "hello" }];
    const run = await runTool(context, { code: "1" }, makeExtra());
    const id = (run.structuredContent as any).sandboxId as string;
    const sandbox = tracking.created[0];
    sandbox.diffResult = { sandboxId: id, files };
    const diff = await diffTool(context, { sandboxId: id, includeDiffContent: false }, makeExtra());
    const diffOut = diff.structuredContent as any;
    assert.equal(diffOut.files[0].content, undefined);
    assert.equal(diffOut.files[0].contentOmitted, true);
    assert.equal(resultText(diff).includes("hello"), false);
    assert.equal(sandbox.diffCalls, 1);

    const diffFull = await diffTool(context, { sandboxId: id }, makeExtra());
    assert.equal((diffFull.structuredContent as any).files[0].content, "hello");

    sandbox.commitResult = { sandboxId: id, files };
    const committed = await commitTool(context, { sandboxId: id }, makeExtra());
    assert.equal(committed.isError, undefined);
    assert.equal(sessions.count(), 0);
    assert.equal(sandbox.commitCalls, 1);

    // Conflict keeps the session; read-only rejects before calling the sandbox.
    const run2 = await runTool(context, { code: "2" }, makeExtra());
    const id2 = (run2.structuredContent as any).sandboxId as string;
    const sb2 = tracking.created[1];
    sb2.commitError = new SandboxError("CONFLICT", "host workspace changed during sandbox; commit aborted");
    const conflict = await commitTool(context, { sandboxId: id2 }, makeExtra());
    assert.equal(errorPayload(conflict).code, "CONFLICT");
    assert.equal(sessions.count(), 1);
    context.policy.readOnly = true;
    const denied = await commitTool(context, { sandboxId: id2 }, makeExtra());
    assert.equal(errorPayload(denied).code, "POLICY_DENIED");
    assert.equal(sb2.commitCalls, 1);
    context.policy.readOnly = false;

    // Kill removes the session; repeated kill is rejected.
    const killed = await killTool(context, { sandboxId: id2 }, makeExtra());
    assert.equal(killed.isError, undefined);
    assert.equal((killed.structuredContent as any).killed, true);
    assert.equal(sessions.count(), 0);
    const killedAgain = await killTool(context, { sandboxId: id2 }, makeExtra());
    assert.equal(errorPayload(killedAgain).code, "SANDBOX_NOT_OWNED");

    // Kill treats NOT_FOUND as already killed.
    const run3 = await runTool(context, { code: "3" }, makeExtra());
    const id3 = (run3.structuredContent as any).sandboxId as string;
    tracking.created[2].killError = new SandboxError("NOT_FOUND", "gone");
    const staleKill = await killTool(context, { sandboxId: id3 }, makeExtra());
    assert.equal(staleKill.isError, undefined);
    assert.equal(sessions.count(), 0);

    // Stale run/diff/commit remove the session and return NOT_FOUND.
    const run4 = await runTool(context, { code: "4" }, makeExtra());
    const id4 = (run4.structuredContent as any).sandboxId as string;
    tracking.created[3].onRunStream = () => {
      throw new SandboxError("NOT_FOUND", "gone");
    };
    const staleRun = await runTool(context, { sandboxId: id4, code: "again" }, makeExtra());
    assert.equal(errorPayload(staleRun).code, "NOT_FOUND");
    assert.equal(sessions.count(), 0);

    const run5 = await runTool(context, { code: "5" }, makeExtra());
    const id5 = (run5.structuredContent as any).sandboxId as string;
    tracking.created[4].diffError = new SandboxError("NOT_FOUND", "gone");
    const staleDiff = await diffTool(context, { sandboxId: id5 }, makeExtra());
    assert.equal(errorPayload(staleDiff).code, "NOT_FOUND");
    assert.equal(sessions.count(), 0);

    const run6 = await runTool(context, { code: "6" }, makeExtra());
    const id6 = (run6.structuredContent as any).sandboxId as string;
    tracking.created[5].commitError = new SandboxError("NOT_FOUND", "gone");
    const staleCommit = await commitTool(context, { sandboxId: id6 }, makeExtra());
    assert.equal(errorPayload(staleCommit).code, "NOT_FOUND");
    assert.equal(sessions.count(), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function resultText(result: any): string {
  return result.content?.map((c: any) => c.text ?? "").join("") ?? "";
}

test("sandbox_ping reports runtimes, old-daemon fallback, protocol errors, and redacts tokens", async () => {
  const root = tempDir("sb-mcp-ping-");
  try {
    const daemon = makeTestDaemon();
    const { context } = makeContext({ root, daemon, policy: { token: "super-secret-token" } });
    const ok = await pingTool(context, {}, makeExtra());
    const out = ok.structuredContent as any;
    assert.equal(out.ok, true);
    assert.equal(out.protocol, "sandbox-engine/1");
    assert.equal(out.runtimes.length, 4);
    assert.equal(out.daemonStartedByServer, false);
    assert.equal(out.sandboxCount, 0);
    assert.equal(out.cliVersion, "0.1.0");
    assert.ok(!resultText(ok).includes("super-secret-token"));

    daemon.pingImpl = async () => ({ ping: defaultPing({ runtimes: undefined }), startedByServer: true });
    const old = await pingTool(context, {}, makeExtra());
    assert.equal((old.structuredContent as any).runtimes, null);
    assert.equal((old.structuredContent as any).daemonStartedByServer, true);

    daemon.pingImpl = async () => {
      const err = new (await import("../src/mcp/policy.js")).McpToolError(
        "DAEMON_INCOMPATIBLE",
        "daemon protocol sandbox-engine/9 is not compatible",
      );
      throw err;
    };
    const incompatible = await pingTool(context, {}, makeExtra());
    assert.equal(errorPayload(incompatible).code, "DAEMON_INCOMPATIBLE");

    daemon.pingImpl = async () => {
      throw new Error("failed with super-secret-token");
    };
    const failed = await pingTool(context, {}, makeExtra());
    assert.equal(errorPayload(failed).code, "INTERNAL");
    assert.ok(!resultText(failed).includes("super-secret-token"));
    assert.match(resultText(failed), /\*\*\*/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
