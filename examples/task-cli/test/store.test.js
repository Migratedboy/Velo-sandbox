import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TaskError, TaskStore } from "../src/store.js";

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "task-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new TaskStore(join(dir, "nested", "tasks.json"));
}

test("add assigns ids, defaults, and persists JSON", (t) => {
  const store = makeStore(t);
  const first = store.add("Write release notes", { priority: "high" });
  const second = store.add("  Run tests  ");
  assert.equal(first.id, 1);
  assert.equal(first.priority, "high");
  assert.equal(first.done, false);
  assert.equal(second.id, 2);
  assert.equal(second.title, "Run tests");
  assert.equal(second.priority, "medium");
  const saved = JSON.parse(readFileSync(store.filePath, "utf8"));
  assert.equal(saved.nextId, 3);
  assert.deepEqual(saved.tasks.map((task) => task.title), ["Write release notes", "Run tests"]);
});

test("add rejects empty, long, and invalid priority input", (t) => {
  const store = makeStore(t);
  assert.throws(() => store.add("   "), (error) => error instanceof TaskError && error.code === "INVALID_TITLE");
  assert.throws(() => store.add("x".repeat(121)), (error) => error instanceof TaskError && error.code === "INVALID_TITLE");
  assert.throws(() => store.add("Task", { priority: "urgent" }), (error) => error instanceof TaskError && error.code === "INVALID_PRIORITY");
  assert.deepEqual(store.list(), []);
});

test("complete, filters, remove, and stats work", (t) => {
  const store = makeStore(t);
  store.add("One");
  store.add("Two");
  store.add("Three");
  const done = store.complete(2);
  assert.equal(done.done, true);
  assert.equal(typeof done.completedAt, "string");
  assert.deepEqual(store.list({ filter: "open" }).map((task) => task.id), [1, 3]);
  assert.deepEqual(store.list({ filter: "done" }).map((task) => task.id), [2]);
  assert.deepEqual(store.stats(), { total: 3, open: 2, done: 1 });
  const removed = store.remove(1);
  assert.equal(removed.id, 1);
  assert.throws(() => store.complete(99), (error) => error instanceof TaskError && error.code === "NOT_FOUND");
  assert.throws(() => store.remove(99), (error) => error instanceof TaskError && error.code === "NOT_FOUND");
  assert.deepEqual(store.list().map((task) => task.id), [2, 3]);
});

test("missing file starts empty and corrupt file fails", (t) => {
  const store = makeStore(t);
  assert.deepEqual(store.list(), []);
  mkdirSync(dirname(store.filePath), { recursive: true });
  writeFileSync(store.filePath, "{broken");
  assert.throws(() => store.list(), (error) => error instanceof TaskError && error.code === "CORRUPT_FILE");
  writeFileSync(store.filePath, JSON.stringify({ nextId: 1 }));
  assert.throws(() => store.list(), (error) => error instanceof TaskError && error.code === "CORRUPT_FILE");
});
