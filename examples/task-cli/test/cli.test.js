import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.js";

function capture() {
  const out = [];
  const err = [];
  return { out, err, io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line) } };
}

function tempFile(t) {
  const dir = mkdtempSync(join(tmpdir(), "task-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "tasks.json");
}

test("cli add, list, done, stats, remove flow", (t) => {
  const file = tempFile(t);
  let c = capture();
  assert.equal(run(["add", "Buy", "milk", "--priority", "high", "--file", file], c.io, {}), 0);
  assert.deepEqual(c.out, ["Added task 1: Buy milk"]);
  c = capture();
  assert.equal(run(["add", "Write", "docs", "--file", file], c.io, {}), 0);
  c = capture();
  assert.equal(run(["list", "--file", file], c.io, {}), 0);
  assert.equal(c.out[0], "1. [ ] (high) Buy milk\n2. [ ] (medium) Write docs");
  c = capture();
  assert.equal(run(["done", "1", "--file", file], c.io, {}), 0);
  assert.deepEqual(c.out, ["Completed task 1: Buy milk"]);
  c = capture();
  assert.equal(run(["list", "--open", "--file", file], c.io, {}), 0);
  assert.equal(c.out[0], "2. [ ] (medium) Write docs");
  c = capture();
  assert.equal(run(["stats", "--json", "--file", file], c.io, {}), 0);
  assert.deepEqual(JSON.parse(c.out[0]), { total: 2, open: 1, done: 1 });
  c = capture();
  assert.equal(run(["remove", "2", "--file", file], c.io, {}), 0);
  assert.deepEqual(c.out, ["Removed task 2: Write docs"]);
  c = capture();
  assert.equal(run(["list", "--file", file], c.io, {}), 0);
  assert.equal(c.out[0], "1. [x] (high) Buy milk");
});

test("cli handles help, usage errors, and missing ids", (t) => {
  const file = tempFile(t);
  let c = capture();
  assert.equal(run(["help"], c.io, {}), 0);
  assert.match(c.out[0], /small offline task manager/);
  c = capture();
  assert.equal(run(["add", "--file", file], c.io, {}), 2);
  assert.match(c.err[0], /title/i);
  c = capture();
  assert.equal(run(["done", "abc", "--file", file], c.io, {}), 2);
  assert.match(c.err[0], /Usage: task done/);
  c = capture();
  assert.equal(run(["done", "99", "--file", file], c.io, {}), 1);
  assert.match(c.err[0], /not found/i);
  c = capture();
  assert.equal(run(["list", "--bogus", "--file", file], c.io, {}), 2);
  assert.match(c.err[0], /Unknown option/);
});

test("cli uses TASK_FILE from environment", (t) => {
  const file = tempFile(t);
  const c = capture();
  assert.equal(run(["add", "From env"], c.io, { TASK_FILE: file }), 0);
  const list = capture();
  assert.equal(run(["list"], list.io, { TASK_FILE: file }), 0);
  assert.equal(list.out[0], "1. [ ] (medium) From env");
});
