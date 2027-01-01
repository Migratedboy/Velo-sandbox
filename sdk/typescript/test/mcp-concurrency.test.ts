import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionStore } from "../src/mcp/sessions.js";
import { diffTool } from "../src/mcp/tools/diff.js";
import { runTool } from "../src/mcp/tools/run.js";
import { McpToolError } from "../src/mcp/policy.js";
import { FakeSandbox, makeContext, makeExtra, makeRunResult } from "./helpers/fake-sandbox.js";

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function errorPayload(result: any): { code: string; message: string } {
  assert.equal(result.isError, true, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("SessionStore queues calls FIFO per sandbox and runs different sandboxes in parallel", async () => {
  const store = new SessionStore();
  const order: string[] = [];
  const sandbox = new FakeSandbox("/ws", {}, "sb-a");
  store.add(sandbox, {
    sandboxId: "sb-a",
    workspace: "/ws",
    runtime: "node",
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  });
  const job = (name: string, delay: number) => async () => {
    order.push(`start-${name}`);
    await new Promise((resolve) => setTimeout(resolve, delay));
    order.push(`end-${name}`);
    return name;
  };
  const results = await Promise.all([
    store.enqueue("sb-a", job("one", 30)),
    store.enqueue("sb-a", job("two", 5)),
    store.enqueue("sb-a", job("three", 1)),
  ]);
  assert.deepEqual(results, ["one", "two", "three"]);
  assert.deepEqual(order, ["start-one", "end-one", "start-two", "end-two", "start-three", "end-three"]);

  const store2 = new SessionStore();
  for (const id of ["sb-1", "sb-2"]) {
    store2.add(new FakeSandbox("/ws", {}, id), {
      sandboxId: id,
      workspace: "/ws",
      runtime: "node",
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    });
  }
  let active = 0;
  let maxActive = 0;
  const blocked = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 30));
    active -= 1;
  };
  await Promise.all([store2.enqueue("sb-1", blocked), store2.enqueue("sb-2", blocked)]);
  assert.equal(maxActive, 2);
});

test("cancelling a queued call removes it without running or killing", async () => {
  const root = tempDir("sb-mcp-q-");
  try {
    const { context, tracking } = makeContext({ root });
    const first = await runTool(context, { code: "1" }, makeExtra());
    const id = (first.structuredContent as any).sandboxId as string;
    const sandbox = tracking.created[0];
    const gate = deferred();
    let started = false;
    sandbox.onRunStream = async () => {
      started = true;
      await gate.promise;
      return makeRunResult(id, { stdout: "first\n" });
    };
    const firstRun = runTool(context, { sandboxId: id, code: "2" }, makeExtra());
    while (!started) await new Promise((resolve) => setTimeout(resolve, 5));
    const controller = new AbortController();
    const queued = runTool(context, { sandboxId: id, code: "3" }, makeExtra({ signal: controller.signal }));
    controller.abort();
    const queuedResult = await queued;
    assert.equal(errorPayload(queuedResult).code, "CANCELLED");
    assert.equal(sandbox.runStreamCalls.length, 2);
    assert.equal(sandbox.killCalls, 0);
    gate.resolve();
    const firstResult = await firstRun;
    assert.equal(firstResult.isError, undefined);
    assert.equal((firstResult.structuredContent as any).stdout, "first\n");
    assert.equal(context.sessions.count(), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an active cancelled run kills its sandbox, returns CANCELLED, and leaves the server healthy", async () => {
  const root = tempDir("sb-mcp-cancel-");
  try {
    const { context, tracking, sessions } = makeContext({ root });
    let runStarted = false;
    const release = deferred();
    const trackingFactory = tracking.factory;
    context.createSandbox = (workspace, defaults) => {
      const sandbox = trackingFactory(workspace, defaults) as FakeSandbox;
      sandbox.onRunStream = async () => {
        runStarted = true;
        await release.promise;
        return makeRunResult(sandbox.id ?? "fake", { exitCode: 130 });
      };
      sandbox.onKill = () => {
        release.resolve();
      };
      return sandbox;
    };
    const controller = new AbortController();
    const call = runTool(
      context,
      { code: "await sleep(60000)", timeoutMs: 120000 },
      makeExtra({ signal: controller.signal }),
    );
    while (!runStarted) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    const result = await call;
    assert.equal(errorPayload(result).code, "CANCELLED");
    const sandbox = tracking.created[0];
    assert.ok(sandbox.killCalls >= 1);
    assert.equal(sessions.count(), 0);

    const controller2 = new AbortController();
    let started2 = false;
    const release2 = deferred();
    context.createSandbox = (workspace, defaults) => {
      const sb = trackingFactory(workspace, defaults) as FakeSandbox;
      sb.onRunStream = async () => {
        started2 = true;
        await release2.promise;
        return makeRunResult(sb.id ?? "fake");
      };
      sb.onKill = () => release2.resolve();
      return sb;
    };
    const call2 = runTool(context, { code: "x" }, makeExtra({ signal: controller2.signal }));
    while (!started2) await new Promise((resolve) => setTimeout(resolve, 5));
    controller2.abort();
    const result2 = await call2;
    assert.equal(errorPayload(result2).code, "CANCELLED");
    assert.equal(sessions.count(), 0);

    // Server still works after cancellations.
    const ok = await runTool(context, { code: "ok" }, makeExtra());
    assert.equal(ok.isError, undefined);
    assert.equal(sessions.count(), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("run queued before diff serializes; diff runs after the run settles", async () => {
  const root = tempDir("sb-mcp-serial-");
  try {
    const { context, tracking } = makeContext({ root });
    const first = await runTool(context, { code: "1" }, makeExtra());
    const id = (first.structuredContent as any).sandboxId as string;
    const sandbox = tracking.created[0];
    const order: string[] = [];
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    sandbox.onRunStream = async () => {
      order.push("run-start");
      await runGate;
      order.push("run-end");
      return makeRunResult(id);
    };
    sandbox.diffResult = { sandboxId: id, files: [{ path: "x", change: "added", content: "x" }] };
    const originalDiff = sandbox.diff.bind(sandbox);
    sandbox.diff = async () => {
      order.push("diff");
      return await originalDiff();
    };
    const running = runTool(context, { sandboxId: id, code: "2" }, makeExtra());
    const diffing = diffTool(context, { sandboxId: id }, makeExtra());
    while (order.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(order, ["run-start"]);
    releaseRun();
    const [runResult, diffResult] = await Promise.all([running, diffing]);
    assert.equal(runResult.isError, undefined);
    assert.equal(diffResult.isError, undefined);
    assert.deepEqual(order, ["run-start", "run-end", "diff"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SessionStore removes queued jobs when a session is removed", async () => {
  const store = new SessionStore();
  store.add(new FakeSandbox("/ws", {}, "sb-x"), {
    sandboxId: "sb-x",
    workspace: "/ws",
    runtime: "node",
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = store.enqueue("sb-x", async () => {
    await gate;
    return 1;
  });
  const queued = store.enqueue("sb-x", async () => 2);
  store.remove("sb-x");
  await assert.rejects(queued, (err: unknown) => err instanceof McpToolError && err.code === "NOT_FOUND");
  release();
  assert.equal(await first, 1);
});
