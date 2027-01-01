import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import test from "node:test";
import { DaemonController } from "../src/mcp/daemon.js";
import { McpToolError } from "../src/mcp/policy.js";
import { FakeDaemon, freePort, startFakeDaemon } from "./helpers/fake-daemon.js";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killedSignals: Array<NodeJS.Signals | number> = [];
  onKill?: (signal: NodeJS.Signals | number) => void;

  kill(signal?: NodeJS.Signals | number): boolean {
    const sig = signal ?? "SIGTERM";
    this.killedSignals.push(sig);
    if (this.onKill) this.onKill(sig);
    else this.emitExit(0, typeof sig === "string" ? sig : null);
    return true;
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

function makeController(endpoint: string, token: string | undefined, overrides: { autoStart?: boolean; autoStartIdleTTL?: number; daemonBin?: string }, log?: (line: string) => void, spawnImpl?: any): DaemonController {
  return new DaemonController(
    endpoint,
    token,
    { autoStart: overrides.autoStart ?? false, autoStartIdleTTL: overrides.autoStartIdleTTL ?? 600, daemonBin: overrides.daemonBin },
    log,
    spawnImpl,
  );
}

test("DaemonController pings, validates protocol, reports auth errors, warns on version mismatch", async () => {
  const daemon = await startFakeDaemon({ expectedToken: "secret" });
  try {
    const logs: string[] = [];
    const controller = makeController(daemon.endpoint, "secret", {}, (line) => logs.push(line));
    const status = await controller.ping();
    assert.equal(status.startedByServer, false);
    assert.equal(status.ping.version, "0.2.0");
    assert.equal(daemon.requests.at(-1)?.token, "secret");
    assert.ok(logs.some((line) => line.includes("warning: CLI version 0.1.0 differs from daemon version 0.2.0")));

    daemon.pingPayload.protocol = "sandbox-engine/9";
    await assert.rejects(controller.ping(), (err: unknown) => err instanceof McpToolError && err.code === "DAEMON_INCOMPATIBLE");
    daemon.pingPayload.protocol = "sandbox-engine/1";

    const wrong = makeController(daemon.endpoint, "wrong", {});
    await assert.rejects(wrong.ping(), (err: unknown) => err instanceof McpToolError && err.code === "UNAUTHORIZED");
    await wrong.stop();
  } finally {
    await daemon.close();
  }
});

test("DaemonController without auto-start returns DAEMON_UNAVAILABLE and never leaks tokens", async () => {
  const port = await freePort();
  const endpoint = `tcp://127.0.0.1:${port}`;
  const controller = makeController(endpoint, "super-secret-token", { autoStart: false });
  try {
    await controller.ping();
    assert.fail("expected failure");
  } catch (err) {
    assert.ok(err instanceof McpToolError, String(err));
    assert.equal(err.code, "DAEMON_UNAVAILABLE");
    assert.match(err.message, /--auto-start/);
    assert.ok(!err.message.includes("super-secret-token"));
    if (process.platform === "win32") assert.match(err.message, /--daemon-bin/);
  }
});

test("auto-start spawns the daemon with idle TTL and token in env only, then stops it", async () => {
  const port = await freePort();
  const endpoint = `tcp://127.0.0.1:${port}`;
  const starts: Array<{ command: string; args: string[]; options: any }> = [];
  let child: FakeChild | undefined;
  let daemon: FakeDaemon | undefined;
  const spawnImpl = (command: string, args: string[], options: any) => {
    starts.push({ command, args, options });
    const fake = new FakeChild();
    child = fake;
    daemon = new FakeDaemon({ listenPort: port });
    void daemon.start();
    fake.onKill = () => {
      fake.emitExit(0, "SIGTERM");
    };
    return fake;
  };
  const logs: string[] = [];
  const controller = makeController(
    endpoint,
    "super-secret-token",
    { autoStart: true, autoStartIdleTTL: 600, daemonBin: "/opt/sandboxd" },
    (line) => logs.push(line),
    spawnImpl,
  );
  try {
    const status = await controller.ping();
    assert.equal(status.startedByServer, true);
    assert.equal(status.ping.protocol, "sandbox-engine/1");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].command, "/opt/sandboxd");
    assert.deepEqual(starts[0].args, ["serve", "--listen", endpoint, "--idle-ttl", "600"]);
    assert.ok(starts[0].args.every((arg) => !arg.includes("super-secret-token")));
    assert.equal(starts[0].options.env.SANDBOX_ENGINE_TOKEN, "super-secret-token");
    assert.equal(starts[0].options.windowsHide, true);
    assert.ok(logs.every((line) => !line.includes("super-secret-token")));
    assert.ok(child);
    await controller.stop();
    assert.deepEqual(child.killedSignals, ["SIGTERM"]);
    await controller.stop();
    assert.equal(child.killedSignals.length, 1);
  } finally {
    await daemon?.close();
  }
});

test("auto-start bind race adopts an external daemon without owning it", async () => {
  const port = await freePort();
  const endpoint = `tcp://127.0.0.1:${port}`;
  let child: FakeChild | undefined;
  let external: FakeDaemon | undefined;
  const spawnImpl = () => {
    const fake = new FakeChild();
    child = fake;
    external = new FakeDaemon({ listenPort: port });
    setTimeout(() => void external?.start(), 20);
    setTimeout(() => {
      fake.stderr.write("sandboxd: listen: address already in use\n");
      fake.emitExit(1, null);
    }, 40);
    return fake;
  };
  const controller = makeController(endpoint, undefined, { autoStart: true, autoStartIdleTTL: 120 }, () => undefined, spawnImpl);
  try {
    const status = await controller.ping();
    assert.equal(status.startedByServer, false);
    assert.equal(status.ping.protocol, "sandbox-engine/1");
    assert.ok(child);
    await controller.stop();
    assert.equal(child.killedSignals.length, 0);
  } finally {
    await external?.close();
  }
});

test("auto-start failure includes the daemon log tail", async () => {
  const port = await freePort();
  const endpoint = `tcp://127.0.0.1:${port}`;
  const spawnImpl = () => {
    const fake = new FakeChild();
    setTimeout(() => {
      fake.stderr.write("sandboxd: listen: bind failed for test\n");
      fake.emitExit(1, null);
    }, 20);
    return fake;
  };
  const controller = makeController(endpoint, undefined, { autoStart: true }, () => undefined, spawnImpl);
  await assert.rejects(controller.ping(), (err: unknown) => {
    assert.ok(err instanceof McpToolError, String(err));
    assert.equal(err.code, "DAEMON_UNAVAILABLE");
    assert.match(err.message, /bind failed for test/);
    return true;
  });
});
