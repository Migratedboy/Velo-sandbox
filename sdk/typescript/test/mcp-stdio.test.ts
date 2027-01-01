import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startFakeDaemon, type FakeDaemon } from "./helpers/fake-daemon.js";

const mcpServerPath = fileURLToPath(new URL("../src/mcp/main.js", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.SANDBOX_ENGINE_TOKEN = "";
  return { ...env, ...extra };
}

interface Connected {
  client: Client;
  transport: StdioClientTransport;
  stderr: () => string;
  close: () => Promise<void>;
}

async function connectServer(args: string[], env: Record<string, string> = {}): Promise<Connected> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: cleanEnv(env),
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "sandbox-mcp-test", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    stderr: () => stderr,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}

function parseError(result: any): { code?: string; message?: string } {
  const text = result.content?.map((c: any) => c.text ?? "").join("") ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

test("MCP stdio server exposes six tools and runs the full sandbox flow via sb mcp", async () => {
  const root = tempDir("sb-mcp-stdio-");
  const daemon: FakeDaemon = await startFakeDaemon();
  let connected: Connected | undefined;
  try {
    connected = await connectServer([cliPath, "mcp", "--root", root, "--endpoint", daemon.endpoint]);
    const { client } = connected;
    assert.match(client.getInstructions() ?? "", /sandbox_run/);
    assert.match(client.getInstructions() ?? "", /sandbox_commit/);
    assert.equal(client.getServerVersion()?.name, "sandbox-engine");

    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      ["sandbox_commit", "sandbox_diff", "sandbox_kill", "sandbox_list", "sandbox_ping", "sandbox_run"],
    );
    for (const tool of tools.tools) {
      assert.ok(tool.description && tool.description.length > 0, tool.name);
      assert.ok(tool.inputSchema, tool.name);
      assert.ok((tool as any).outputSchema, tool.name);
      assert.ok((tool as any).annotations, tool.name);
      assert.equal((tool as any).annotations.openWorldHint, false);
    }
    const runTool = tools.tools.find((tool) => tool.name === "sandbox_run")!;
    assert.match(runTool.description ?? "", /timeoutMs 5000/);
    assert.match(runTool.description ?? "", /maxMemoryMiB 512/);
    assert.match(runTool.description ?? "", /includeDiffContent/);
    const pingTool = tools.tools.find((tool) => tool.name === "sandbox_ping")!;
    assert.match(pingTool.description ?? "", /PING\.runtimes/);

    const ping = await client.callTool({ name: "sandbox_ping", arguments: {} });
    assert.equal(ping.isError, undefined);
    const pingOut = ping.structuredContent as any;
    assert.equal(pingOut.ok, true);
    assert.equal(pingOut.endpoint, daemon.endpoint);
    assert.equal(pingOut.runtimes.length, 4);
    assert.equal(pingOut.protocol, "sandbox-engine/1");

    const run = await client.callTool({ name: "sandbox_run", arguments: { code: "console.log('hi')" } });
    assert.equal(run.isError, undefined, JSON.stringify(run));
    const runOut = run.structuredContent as any;
    const sandboxId = runOut.sandboxId as string;
    assert.match(sandboxId, /^sb-/);
    assert.equal(runOut.stdout, "ok\n");
    assert.equal(runOut.resultTruncated, false);
    assert.ok(!((run as any).content[0] as any).text.includes('"stdout"'));
    assert.equal(daemon.requests.find((r) => r.op === "RUN_STREAM")?.payload.code, "console.log('hi')");

    const list1 = await client.callTool({ name: "sandbox_list", arguments: {} });
    assert.equal((list1.structuredContent as any).sessions.length, 1);
    assert.equal((list1.structuredContent as any).sessions[0].workspace, root);

    const diff = await client.callTool({ name: "sandbox_diff", arguments: { sandboxId, includeDiffContent: false } });
    assert.equal(diff.isError, undefined);
    const diffOut = diff.structuredContent as any;
    assert.equal(diffOut.files.length, 1);
    assert.equal(diffOut.files[0].content, undefined);
    assert.equal(diffOut.files[0].contentOmitted, true);

    const commit = await client.callTool({ name: "sandbox_commit", arguments: { sandboxId } });
    assert.equal(commit.isError, undefined);
    assert.equal((commit.structuredContent as any).files[0].path, "out.txt");
    const listEmpty = await client.callTool({ name: "sandbox_list", arguments: {} });
    assert.equal((listEmpty.structuredContent as any).sessions.length, 0);

    const commandRun = await client.callTool({ name: "sandbox_run", arguments: { command: ["node", "-e", "console.log(1)"], runtime: "node" } });
    assert.equal(commandRun.isError, undefined, JSON.stringify(commandRun));
    const commandId = (commandRun.structuredContent as any).sandboxId as string;
    const commandPayload = [...daemon.requests].reverse().find((r) => r.op === "RUN_STREAM")?.payload;
    assert.match(commandPayload.code, /spawnSync/);
    assert.match(commandPayload.code, /"node"/);
    const diff2 = await client.callTool({ name: "sandbox_diff", arguments: { sandboxId: commandId } });
    assert.equal((diff2.structuredContent as any).files[0].content, "ok\n");
    const kill = await client.callTool({ name: "sandbox_kill", arguments: { sandboxId: commandId } });
    assert.equal(kill.isError, undefined);
    assert.equal((kill.structuredContent as any).killed, true);
    const killedAgain = await client.callTool({ name: "sandbox_kill", arguments: { sandboxId: commandId } });
    assert.equal(killedAgain.isError, true);
    assert.equal(parseError(killedAgain).code, "SANDBOX_NOT_OWNED");

    const invalidArgs = await client.callTool({ name: "sandbox_run", arguments: { code: "x", unknown: true } });
    assert.equal(invalidArgs.isError, true);
    const invalidCombo = await client.callTool({ name: "sandbox_run", arguments: { code: "x", command: "echo" } });
    assert.equal(invalidCombo.isError, true);
  } finally {
    await connected?.close();
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox-mcp bin starts, handles cancellation with KILL, and cleans up on disconnect", async () => {
  const root = tempDir("sb-mcp-bin-");
  const daemon: FakeDaemon = await startFakeDaemon({
    onRun: (payload) => {
      if (typeof payload.code === "string" && payload.code.includes("sleep-marker")) {
        return { waitForKill: true, stdout: "starting\n" };
      }
      return { stdout: "ok\n", fileDiffs: [{ path: "a.txt", change: "added", kind: "file", content: "a" }] };
    },
  });
  let connected: Connected | undefined;
  try {
    connected = await connectServer([mcpServerPath, "--root", root, "--endpoint", daemon.endpoint]);
    const { client } = connected;
    const controller = new AbortController();
    const pending = client
      .callTool({ name: "sandbox_run", arguments: { code: "sleep-marker", timeoutMs: 120000 } }, undefined, {
        signal: controller.signal,
      })
      .catch((err: unknown) => err);
    await waitFor(() => daemon.events.some((event) => event.type === "start"));
    controller.abort();
    await pending;
    await waitFor(() => daemon.killedIds.length > 0);
    // The server removes its session after cancellation; poll sandbox_list.
    const deadline = Date.now() + 3000;
    let sessions = -1;
    while (Date.now() < deadline) {
      const listed = await client.callTool({ name: "sandbox_list", arguments: {} });
      sessions = (listed.structuredContent as any).sessions.length;
      if (sessions === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(sessions, 0);

    const healthy = await client.callTool({ name: "sandbox_run", arguments: { code: "console.log('after')" } });
    assert.equal(healthy.isError, undefined, JSON.stringify(healthy));
    const activeId = (healthy.structuredContent as any).sandboxId as string;
    assert.ok(activeId);
    const ping = await client.callTool({ name: "sandbox_ping", arguments: {} });
    assert.equal(ping.isError, undefined);

    // Closing the client closes stdin: server must kill owned sessions and exit.
    await connected.close();
    connected = undefined;
    await waitFor(() => daemon.killedIds.includes(activeId));
  } finally {
    await connected?.close();
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("--help works for sandbox-mcp and sb mcp, and EOF exits 0 with no stdout noise", async () => {
  const root = tempDir("sb-mcp-help-");
  const daemon: FakeDaemon = await startFakeDaemon();
  try {
    const directHelp = spawnSync(process.execPath, [mcpServerPath, "--help"], { encoding: "utf8" });
    assert.equal(directHelp.status, 0, directHelp.stderr);
    assert.match(directHelp.stdout, /--root DIR/);
    assert.match(directHelp.stdout, /--max-result-bytes/);
    assert.equal(directHelp.stderr, "");

    const sbHelp = spawnSync(process.execPath, [cliPath, "mcp", "--help"], { encoding: "utf8" });
    assert.equal(sbHelp.status, 0, sbHelp.stderr);
    assert.match(sbHelp.stdout, /sandbox-mcp/);

    const badRoot = spawnSync(process.execPath, [mcpServerPath, "--root", path.join(root, "missing")], { encoding: "utf8" });
    assert.equal(badRoot.status, 2);
    assert.match(badRoot.stderr, /root does not exist/);
    assert.equal(badRoot.stdout, "");

    const badFlag = spawnSync(process.execPath, [mcpServerPath, "--nope"], { encoding: "utf8" });
    assert.equal(badFlag.status, 2);
    assert.match(badFlag.stderr, /unknown option/);

    // EOF on stdin exits 0 and writes nothing to stdout.
    const exitResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const proc = spawn(process.execPath, [mcpServerPath, "--root", root, "--endpoint", daemon.endpoint], {
        env: cleanEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      proc.on("error", reject);
      proc.on("close", (code) => resolve({ code, stdout, stderr }));
      proc.stdin.end();
    });
    assert.equal(exitResult.code, 0, exitResult.stderr);
    assert.equal(exitResult.stdout, "");
  } finally {
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
