import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { callDaemon } from "../src/client.js";

const mcpServerPath = fileURLToPath(new URL("../src/mcp/main.js", import.meta.url));

const liveRoot = process.env.SANDBOX_MCP_LIVE_ROOT;
const liveEndpoint = process.env.SANDBOX_MCP_LIVE_ENDPOINT;
const liveToken = process.env.SANDBOX_MCP_LIVE_TOKEN;
const liveAutoEndpoint = process.env.SANDBOX_MCP_LIVE_AUTOSTART_ENDPOINT;
const liveDaemonBin = process.env.SANDBOX_MCP_LIVE_DAEMON_BIN;
const skipLive = !liveRoot || !liveEndpoint;
const debugLive = process.env.SANDBOX_MCP_LIVE_DEBUG === "1";
const logLive = (message: string): void => {
  if (debugLive) console.error(`[live] ${message}`);
};

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for condition");
}

test("live daemon: six MCP tools, cancellation, stale sessions, policy", { skip: skipLive }, async (t) => {
  const root = liveRoot as string;
  const endpoint = liveEndpoint as string;
  const token = liveToken || "";
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  if (token) env.SANDBOX_ENGINE_TOKEN = token;
  else env.SANDBOX_ENGINE_TOKEN = "";

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpServerPath, "--root", root, "--endpoint", endpoint, "--allow-network", "--allow-volume"],
    env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "sandbox-mcp-live", version: "1.0.0" });
  logLive("connecting");
  await client.connect(transport);
  logLive("connected");
  try {
    const ping = await client.callTool({ name: "sandbox_ping", arguments: {} });
    logLive("ping done");
    assert.equal(ping.isError, undefined, JSON.stringify(ping));
    const pingOut = ping.structuredContent as any;
    assert.equal(pingOut.protocol, "sandbox-engine/1");
    assert.ok(Array.isArray(pingOut.runtimes), "expected PING.runtimes array");
    logLive(`runtimes ${JSON.stringify(pingOut.runtimes)}`);
    assert.ok(pingOut.runtimes.some((r: any) => r.name === "node" && r.available === true), JSON.stringify(pingOut.runtimes));

    const hostFile = path.join(root, "out.txt");
    fs.rmSync(hostFile, { force: true });
    const run = await client.callTool({
      name: "sandbox_run",
      arguments: {
        code: "const fs = require('fs'); fs.writeFileSync('out.txt', 'live\\n'); console.log('live-ok');",
      },
    });
    assert.equal(run.isError, undefined, JSON.stringify(run));
    const runOut = run.structuredContent as any;
    const id = runOut.sandboxId as string;
    assert.match(id, /^sb_/);
    assert.equal(runOut.stdout, "live-ok\n");
    assert.equal(runOut.fileDiffs[0].path, "out.txt");
    assert.equal(runOut.fileDiffs[0].content, "live\n");
    assert.equal(fs.existsSync(hostFile), false);
    logLive("code run done");

    const list = await client.callTool({ name: "sandbox_list", arguments: {} });
    assert.equal((list.structuredContent as any).sessions.length, 1);
    const diffHidden = await client.callTool({ name: "sandbox_diff", arguments: { sandboxId: id, includeDiffContent: false } });
    assert.equal(diffHidden.isError, undefined);
    assert.equal((diffHidden.structuredContent as any).files[0].contentOmitted, true);
    const diffShown = await client.callTool({ name: "sandbox_diff", arguments: { sandboxId: id } });
    assert.equal((diffShown.structuredContent as any).files[0].content, "live\n");
    const commit = await client.callTool({ name: "sandbox_commit", arguments: { sandboxId: id } });
    assert.equal(commit.isError, undefined, JSON.stringify(commit));
    assert.equal(fs.readFileSync(hostFile, "utf8"), "live\n");
    logLive("commit done");
    const listAfterCommit = await client.callTool({ name: "sandbox_list", arguments: {} });
    assert.equal((listAfterCommit.structuredContent as any).sessions.length, 0);

    const commandRun = await client.callTool({
      name: "sandbox_run",
      arguments: { command: ["node", "-e", "console.log(process.argv[1])", "arg with space"], runtime: "node" },
    });
    assert.equal(commandRun.isError, undefined, JSON.stringify(commandRun));
    assert.equal((commandRun.structuredContent as any).stdout, "arg with space\n");
    const commandId = (commandRun.structuredContent as any).sandboxId as string;
    const shellRun = await client.callTool({
      name: "sandbox_run",
      arguments: { sandboxId: commandId, command: "echo shell-ok > shell.txt", shell: true },
    });
    assert.equal(shellRun.isError, undefined, JSON.stringify(shellRun));
    assert.equal((shellRun.structuredContent as any).fileDiffs[0].path, "shell.txt");
    const kill = await client.callTool({ name: "sandbox_kill", arguments: { sandboxId: commandId } });
    assert.equal(kill.isError, undefined);
    assert.equal(fs.existsSync(path.join(root, "shell.txt")), false);
    logLive("command/shell/kill done");

    // Policy: volume outside root rejected, foreign ID rejected.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-mcp-live-out-"));
    try {
      const outsideRun = await client.callTool({
        name: "sandbox_run",
        arguments: { code: "console.log(1)", workspace: outsideDir },
      });
      assert.equal(outsideRun.isError, true);
      const outsideMsg = JSON.parse((outsideRun as any).content[0].text);
      assert.equal(outsideMsg.code, "POLICY_DENIED");
      const volumeRun = await client.callTool({
        name: "sandbox_run",
        arguments: { code: "1", volumes: [{ hostPath: outsideDir, sandboxPath: "x" }] },
      });
      assert.equal(volumeRun.isError, true);
      assert.equal(JSON.parse((volumeRun as any).content[0].text).code, "POLICY_DENIED");
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
    const foreign = await client.callTool({ name: "sandbox_run", arguments: { sandboxId: "sb_foreign", code: "1" } });
    assert.equal(foreign.isError, true);
    assert.equal(JSON.parse((foreign as any).content[0].text).code, "SANDBOX_NOT_OWNED");

    // Stale session: kill behind the server's back, then diff must report NOT_FOUND and clear it.
    const staleRun = await client.callTool({ name: "sandbox_run", arguments: { code: "console.log('stale')" } });
    assert.equal(staleRun.isError, undefined);
    const staleId = (staleRun.structuredContent as any).sandboxId as string;
    const rawKill = await callDaemon(endpoint, "KILL", { sandboxId: staleId }, token || undefined, 5000);
    assert.equal(rawKill.ok, true);
    const staleDiff = await client.callTool({ name: "sandbox_diff", arguments: { sandboxId: staleId } });
    assert.equal(staleDiff.isError, true);
    assert.equal(JSON.parse((staleDiff as any).content[0].text).code, "NOT_FOUND");
    const listAfterStale = await client.callTool({ name: "sandbox_list", arguments: {} });
    assert.equal((listAfterStale.structuredContent as any).sessions.length, 0);
    logLive("stale session done");

    // Active cancellation: long run is killed quickly and server stays healthy.
    const controller = new AbortController();
    const startedAt = Date.now();
    let progressSeen = false;
    const longRun = client
      .callTool(
        {
          name: "sandbox_run",
          arguments: { code: "console.log('started'); setTimeout(() => {}, 60000)", timeoutMs: 120000 },
        },
        undefined,
        {
          signal: controller.signal,
          onprogress: () => {
            progressSeen = true;
          },
        },
      )
      .catch((err: unknown) => err);
    await waitFor(() => progressSeen, 15000);
    logLive("aborting long run");
    controller.abort();
    await longRun;
    logLive("aborted; waiting for session cleanup");
    await waitFor(async () => {
      const listed = await client.callTool({ name: "sandbox_list", arguments: {} });
      return (listed.structuredContent as any).sessions.length === 0;
    });
    logLive(`cancel cleanup done in ${Date.now() - startedAt} ms`);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 15000, `cancellation took ${elapsed} ms`);
    const afterCancel = await client.callTool({ name: "sandbox_run", arguments: { code: "console.log('healthy')" } });
    assert.equal(afterCancel.isError, undefined, JSON.stringify(afterCancel));
    assert.equal((afterCancel.structuredContent as any).stdout, "healthy\n");
    const finalId = (afterCancel.structuredContent as any).sandboxId as string;
    const finalKill = await client.callTool({ name: "sandbox_kill", arguments: { sandboxId: finalId } });
    assert.equal(finalKill.isError, undefined);

    logLive("healthy run done; starting read-only client");
    // Read-only mode is covered by a separate connection below.
    const roTransport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerPath, "--root", root, "--endpoint", endpoint, "--read-only"],
      env,
      stderr: "pipe",
    });
    const roClient = new Client({ name: "sandbox-mcp-live-ro", version: "1.0.0" });
    await roClient.connect(roTransport);
    try {
      const roRun = await roClient.callTool({ name: "sandbox_run", arguments: { code: "console.log('ro')" } });
      assert.equal(roRun.isError, undefined, JSON.stringify(roRun));
      const roId = (roRun.structuredContent as any).sandboxId as string;
      const roCommit = await roClient.callTool({ name: "sandbox_commit", arguments: { sandboxId: roId } });
      assert.equal(roCommit.isError, true);
      assert.equal(JSON.parse((roCommit as any).content[0].text).code, "POLICY_DENIED");
      const roKill = await roClient.callTool({ name: "sandbox_kill", arguments: { sandboxId: roId } });
      assert.equal(roKill.isError, undefined);
    } finally {
      await roClient.close().catch(() => undefined);
    }
    logLive("read-only done; closing main client");
    void t;
  } finally {
    await client.close().catch(() => undefined);
    logLive("main client closed");
    assert.equal(stderr.includes("Unhandled"), false);
  }
});

test("live daemon: auto-start with idle TTL, tool call, and daemon stop on shutdown", { skip: skipLive || !liveAutoEndpoint || !liveDaemonBin }, async () => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.SANDBOX_ENGINE_TOKEN = liveToken || "";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      mcpServerPath,
      "--root",
      liveRoot as string,
      "--endpoint",
      liveAutoEndpoint as string,
      "--auto-start",
      "--auto-start-idle-ttl",
      "60",
      "--daemon-bin",
      liveDaemonBin as string,
    ],
    env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "sandbox-mcp-live-auto", version: "1.0.0" });
  await client.connect(transport);
  try {
    const ping = await client.callTool({ name: "sandbox_ping", arguments: {} });
    assert.equal(ping.isError, undefined, JSON.stringify(ping));
    const pingOut = ping.structuredContent as any;
    assert.equal(pingOut.daemonStartedByServer, true);
    assert.equal(pingOut.ok, true);
    assert.ok(!JSON.stringify(ping).includes(liveToken || "\u0000"));

    const run = await client.callTool({ name: "sandbox_run", arguments: { code: "console.log('autostart-ok')" } });
    assert.equal(run.isError, undefined, JSON.stringify(run));
    assert.equal((run.structuredContent as any).stdout, "autostart-ok\n");
    const id = (run.structuredContent as any).sandboxId as string;
    const kill = await client.callTool({ name: "sandbox_kill", arguments: { sandboxId: id } });
    assert.equal(kill.isError, undefined);
    assert.ok(!stderr.includes(liveToken || "\u0000"));
  } finally {
    await client.close().catch(() => undefined);
  }
  await waitFor(async () => {
    try {
      await callDaemon(liveAutoEndpoint as string, "PING", {}, liveToken || undefined, 400);
      return false;
    } catch {
      return true;
    }
  });
});
