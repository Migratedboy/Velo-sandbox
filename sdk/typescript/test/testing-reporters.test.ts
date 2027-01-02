import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { escapeXml, renderJson, renderJUnit, renderText, writeFileAtomic } from "../src/testing/reporters.js";
import type { ShardResult, TestReport } from "../src/testing/types.js";

function shard(overrides: Partial<ShardResult>): ShardResult {
  return {
    index: 0,
    total: 1,
    targets: ["test/a.test.js"],
    resolvedCommand: ["node", "--test", "test/a.test.js"],
    skipped: false,
    cancelled: false,
    ok: true,
    exitCode: 0,
    durationMs: 100,
    timedOut: false,
    truncated: false,
    warmHit: false,
    stdout: "",
    stderr: "",
    warnings: [],
    fileDiffs: [],
    ...overrides,
  };
}

function makeReport(shardResults: ShardResult[]): TestReport {
  return {
    schemaVersion: 1,
    ok: shardResults.every((item) => item.ok || item.skipped),
    exitCode: shardResults.some((item) => !item.ok && !item.skipped) ? 1 : 0,
    durationMs: 250,
    workspace: "/tmp/proj",
    runtime: "node",
    cwd: ".",
    shards: shardResults.length,
    command: ["node", "--test"],
    targets: ["test/a.test.js"],
    shardResults,
  };
}

test("JSON report keeps schema version 1 fields and skipped/cancelled shards", () => {
  const report = makeReport([
    shard({ index: 0, total: 2 }),
    shard({ index: 1, total: 2, ok: false, exitCode: 1, stderr: "boom" }),
    shard({ index: 2, total: 2, skipped: true, targets: [], resolvedCommand: ["node", "--test"], exitCode: 0 }),
  ]);
  const parsed = JSON.parse(renderJson(report)) as TestReport;
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.exitCode, 1);
  assert.equal(parsed.shardResults.length, 3);
  assert.equal(parsed.shardResults[1].stderr, "boom");
  assert.equal(parsed.shardResults[2].skipped, true);
  assert.deepEqual(parsed.shardResults[0].resolvedCommand, ["node", "--test", "test/a.test.js"]);
});

test("text reporter prints summary and failed shard lines", () => {
  const report = makeReport([
    shard({ index: 0, total: 2 }),
    shard({ index: 1, total: 2, ok: false, exitCode: 1, timedOut: true, targets: ["test/b.test.js"] }),
  ]);
  const text = renderText(report);
  assert.match(text, /\[sb test\] 2 shards: 1 passed, 1 failed in 250 ms/);
  assert.match(text, /shard 2\/2 failed \(timed out\): test\/b\.test\.js/);
});

test("JUnit reporter escapes XML and counts suites, failures, and skips", () => {
  assert.equal(escapeXml(`a & b < c > d "e" 'f'`), "a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;");
  const report = makeReport([
    shard({ index: 0, total: 3 }),
    shard({
      index: 1,
      total: 3,
      ok: false,
      exitCode: 1,
      stdout: "<bad> & ]]>",
      stderr: "err \u0001",
      targets: ["a&b.test.js"],
    }),
    shard({ index: 2, total: 3, skipped: true, targets: [], resolvedCommand: ["node", "--test"] }),
  ]);
  const xml = renderJUnit(report, new Date("2027-01-02T00:00:00.000Z"));
  assert.match(xml, /<testsuites name="sandbox-engine" tests="3" failures="1" skipped="1"/);
  assert.match(xml, /<testsuite name="sb shard 2\/3" tests="1" failures="1" skipped="0"/);
  assert.match(xml, /<failure message="exit code 1" type="failure">/);
  assert.match(xml, /&lt;bad&gt; &amp; \]\]&gt;/);
  assert.match(xml, /<skipped message="no targets for shard"\/>/);
  assert.match(xml, /timestamp="2027-01-02T00:00:00.000Z"/);
  assert.doesNotMatch(xml, /\u0001/);
  assert.match(xml, /sb.targets" value="a&amp;b\.test\.js"/);
});

test("JUnit failure text is capped at 64 KiB with a marker", () => {
  const big = "x".repeat(70 * 1024);
  const report = makeReport([shard({ ok: false, exitCode: 1, stdout: big })]);
  const xml = renderJUnit(report);
  assert.match(xml, /\.\.\.\[truncated\]/);
  assert.ok(xml.length < big.length);
});

test("JUnit failure text cap counts UTF-8 bytes without breaking characters", () => {
  const big = "é".repeat(40 * 1024);
  const report = makeReport([shard({ ok: false, exitCode: 1, stdout: big })]);
  const xml = renderJUnit(report);
  const match = /<failure[^>]*>([\s\S]*)<\/failure>/.exec(xml);
  assert.ok(match);
  const text = match[1];
  assert.match(text, /\.\.\.\[truncated\]$/);
  const payload = text.slice(0, -"\n...[truncated]".length);
  assert.equal(Buffer.byteLength(payload, "utf8"), 64 * 1024);
  assert.ok(!payload.startsWith("\uFFFD"));
  assert.equal(Buffer.from(payload, "utf8").toString("utf8"), payload);
});

test("atomic write replaces the file and leaves the old file on failure", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-test-write-"));
  const file = path.join(dir, "report.json");
  try {
    writeFileAtomic(file, "one");
    assert.equal(fs.readFileSync(file, "utf8"), "one");
    writeFileAtomic(file, "two");
    assert.equal(fs.readFileSync(file, "utf8"), "two");
    assert.throws(() => writeFileAtomic(path.join(dir, "missing", "out.json"), "x"));
    assert.equal(fs.readFileSync(file, "utf8"), "two");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
