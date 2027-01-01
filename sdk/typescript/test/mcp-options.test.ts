import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildPolicy, MCP_HELP, parseMcpOptions, UsageError } from "../src/mcp/options.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("parseMcpOptions defaults and all flags", () => {
  const defaults = parseMcpOptions([]);
  assert.deepEqual(defaults.roots, []);
  assert.equal(defaults.readOnly, false);
  assert.equal(defaults.allowNetwork, false);
  assert.equal(defaults.allowVolume, false);
  assert.equal(defaults.autoStart, false);
  assert.equal(defaults.autoStartIdleTTL, 600);
  assert.equal(defaults.maxResultBytes, 1048576);
  assert.equal(defaults.progressIntervalMs, 100);

  const parsed = parseMcpOptions([
    "--root",
    "/a",
    "--root=/b",
    "--read-only",
    "--allow-network",
    "--allow-volume",
    "--auto-start",
    "--auto-start-idle-ttl",
    "120",
    "--daemon-bin",
    "/bin/sandboxd",
    "--endpoint",
    "tcp://127.0.0.1:7000",
    "--token=secret",
    "--max-result-bytes=65536",
    "--progress-interval-ms=0",
  ]);
  assert.deepEqual(parsed.roots, ["/a", "/b"]);
  assert.equal(parsed.readOnly, true);
  assert.equal(parsed.allowNetwork, true);
  assert.equal(parsed.allowVolume, true);
  assert.equal(parsed.autoStart, true);
  assert.equal(parsed.autoStartIdleTTL, 120);
  assert.equal(parsed.daemonBin, "/bin/sandboxd");
  assert.equal(parsed.endpoint, "tcp://127.0.0.1:7000");
  assert.equal(parsed.token, "secret");
  assert.equal(parsed.maxResultBytes, 65536);
  assert.equal(parsed.progressIntervalMs, 0);
});

test("parseMcpOptions rejects bad flags and values", () => {
  for (const argv of [
    ["--nope"],
    ["--root"],
    ["--max-result-bytes", "10"],
    ["--max-result-bytes", "abc"],
    ["--auto-start-idle-ttl", "0"],
    ["--progress-interval-ms", "99999"],
    ["--read-only=1"],
    ["--daemon-bin", " "],
    ["--endpoint="],
  ]) {
    assert.throws(() => parseMcpOptions(argv), UsageError, argv.join(" "));
  }
  assert.equal(parseMcpOptions(["--help"]).help, true);
  assert.equal(parseMcpOptions(["-h"]).help, true);
  assert.match(MCP_HELP, /sandbox_run, sandbox_diff, sandbox_commit, sandbox_kill, sandbox_list, sandbox_ping/);
  assert.match(MCP_HELP, /--max-result-bytes/);
});

test("buildPolicy resolves roots, endpoint, token, and rejects bad roots", () => {
  const root = tempDir("sb-mcp-opt-");
  const file = path.join(root, "file.txt");
  fs.writeFileSync(file, "x");
  try {
    const parsed = parseMcpOptions(["--root", root, "--root", root, "--socket", "/tmp/test.sock"]);
    const policy = buildPolicy(parsed, { SANDBOX_ENGINE_TOKEN: "env-token" });
    assert.deepEqual(policy.roots, [fs.realpathSync(root)]);
    assert.equal(policy.endpoint, "unix:///tmp/test.sock");
    assert.equal(policy.token, "env-token");
    assert.equal(policy.readOnly, false);

    const withToken = buildPolicy(parseMcpOptions(["--root", root, "--token", "flag-token", "--endpoint", "tcp://127.0.0.1:1"]), {
      SANDBOX_ENGINE_TOKEN: "env-token",
    });
    assert.equal(withToken.token, "flag-token");
    assert.equal(withToken.endpoint, "tcp://127.0.0.1:1");

    assert.throws(() => buildPolicy(parseMcpOptions(["--root", path.join(root, "missing")])), UsageError);
    assert.throws(() => buildPolicy(parseMcpOptions(["--root", file])), UsageError);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
