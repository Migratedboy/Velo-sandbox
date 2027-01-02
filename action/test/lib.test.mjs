import test from "node:test";
import assert from "node:assert/strict";
import * as lib from "../lib.mjs";

test("splitLines", () => {
  assert.deepEqual(lib.splitLines("a\nb\r\nc\n\n"), ["a", "b", "c"]);
});

test("parseCommand", () => {
  assert.deepEqual(lib.parseCommand("node --test 'a b'"), ["node", "--test", "a b"]);
  assert.throws(() => lib.parseCommand("echo 'unterminated"), /unterminated/);
});

test("resolvePlatform", () => {
  const p = lib.resolvePlatform("linux", "x64");
  assert.equal(p.asset, "sandboxd-linux-amd64");
});

test("buildTestArgs", () => {
  const args = lib.buildTestArgs({
    workspaceAbs: "/w",
    runtime: "node",
    cwd: ".",
    shards: 2,
    timeoutMs: 30000,
    files: [],
    memoryMiB: undefined,
    cpu: undefined,
    networkAllow: ["example.com:443"],
    secrets: [],
    envPairs: [],
    report: "junit",
    reportAbs: "/w/report.xml",
    summaryPath: "/tmp/summary.json",
    commandArgv: ["node", "--test"],
  });
  assert.ok(args.includes("--allow-network"));
  assert.ok(args.includes("--network-allow"));
});
