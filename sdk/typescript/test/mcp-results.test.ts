import assert from "node:assert/strict";
import test from "node:test";
import { boundResult, stripDiffContent } from "../src/mcp/results.js";
import { ProgressReporter } from "../src/mcp/progress.js";

function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

test("stripDiffContent removes content and marks contentOmitted without mutating input", () => {
  const files = [
    { path: "a.txt", change: "modified" as const, kind: "file" as const, content: "hello" },
    { path: "b.bin", change: "added" as const, kind: "file" as const, contentBase64: "AQID" },
    { path: "link", change: "added" as const, kind: "symlink" as const, target: "../x" },
    { path: "dir", change: "added" as const, kind: "directory" as const },
  ];
  const stripped = stripDiffContent(files);
  assert.equal(stripped[0].content, undefined);
  assert.equal(stripped[0].contentOmitted, true);
  assert.equal(stripped[1].contentBase64, undefined);
  assert.equal(stripped[1].contentOmitted, true);
  assert.equal(stripped[2].contentOmitted, undefined);
  assert.equal(stripped[3].contentOmitted, undefined);
  assert.equal(files[0].content, "hello");
});

test("boundResult leaves small results unchanged and bounds large ones", () => {
  const small = { sandboxId: "sb-1", stdout: "hi\n", resultTruncated: false };
  assert.deepEqual(boundResult(small, 1024), small);

  const large = { sandboxId: "sb-1", stdout: "a".repeat(5000), stderr: "b".repeat(5000), resultTruncated: false };
  const bounded = boundResult(large, 1000) as typeof large;
  assert.equal(bounded.resultTruncated, true);
  assert.ok(byteSize(bounded) <= 1000, `size ${byteSize(bounded)}`);
  assert.match(bounded.stdout, /truncated by sandbox-mcp/);
  assert.match(bounded.stderr, /truncated by sandbox-mcp/);
});

test("boundResult strips diff content before trimming stdout", () => {
  const value = {
    sandboxId: "sb-1",
    stdout: "keep me",
    stderr: "",
    fileDiffs: [{ path: "big.txt", change: "added", content: "x".repeat(5000) }],
    resultTruncated: false,
  };
  const bounded = boundResult(value, 1024) as typeof value;
  assert.equal(bounded.resultTruncated, true);
  assert.equal(bounded.stdout, "keep me");
  const firstDiff = bounded.fileDiffs[0] as any;
  assert.equal(firstDiff.content, undefined);
  assert.equal(firstDiff.contentOmitted, true);
  assert.ok(byteSize(bounded) <= 1024);
});

test("ProgressReporter respects tokens, throttles, caps messages, and stops", async () => {
  const sent: Array<{ progressToken: unknown; progress: number; message: string }> = [];
  const sender = async (notification: { method: string; params?: Record<string, unknown> }) => {
    assert.equal(notification.method, "notifications/progress");
    sent.push(notification.params as any);
  };

  const silent = new ProgressReporter(undefined, sender, 10);
  silent.push("stdout", "nope");
  await silent.finish();
  assert.equal(sent.length, 0);

  const reporter = new ProgressReporter("tok", sender, 50);
  reporter.push("stdout", "hello ");
  reporter.push("stderr", "oops");
  await reporter.finish();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].progressToken, "tok");
  assert.equal(sent[0].progress, 1);
  assert.match(sent[0].message, /hello /);
  assert.match(sent[0].message, /oops/);

  sent.length = 0;
  const throttled = new ProgressReporter("tok2", sender, 20);
  throttled.push("stdout", "first");
  await new Promise((resolve) => setTimeout(resolve, 40));
  throttled.push("stdout", "second");
  await throttled.finish();
  assert.ok(sent.length >= 2, `expected timed batch + final flush, got ${sent.length}`);
  assert.deepEqual(sent.map((s) => s.progress), sent.map((_, i) => i + 1));

  sent.length = 0;
  const capped = new ProgressReporter("tok3", sender, 1000);
  capped.push("stdout", "z".repeat(10000));
  await capped.finish();
  assert.equal(sent.length, 1);
  assert.ok(Buffer.byteLength(sent[0].message, "utf8") <= 4096);
  assert.match(sent[0].message, /truncated/);

  sent.length = 0;
  const cancelled = new ProgressReporter("tok4", sender, 0);
  cancelled.push("stdout", "x");
  cancelled.stop();
  await cancelled.finish();
  assert.equal(sent.length, 0);
});
