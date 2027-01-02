import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverTargets, globToRegExp, normalizePattern, presetForRuntime, TestingError } from "../src/testing/discover.js";

function makeWorkspace(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-test-discover-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

test("glob matcher supports *, **, ?, and {a,b}", () => {
  assert.equal(globToRegExp("**/*.test.{js,mjs,cjs}").test("test/a.test.js"), true);
  assert.equal(globToRegExp("**/*.test.{js,mjs,cjs}").test("a.test.mjs"), true);
  assert.equal(globToRegExp("**/*.test.{js,mjs,cjs}").test("src/deep/b.test.cjs"), true);
  assert.equal(globToRegExp("**/*.test.{js,mjs,cjs}").test("src/b.spec.js"), false);
  assert.equal(globToRegExp("tests/test_?.py").test("tests/test_a.py"), true);
  assert.equal(globToRegExp("tests/test_?.py").test("tests/test_ab.py"), false);
  assert.equal(globToRegExp("test/*.js").test("test/x.js"), true);
  assert.equal(globToRegExp("test/*.js").test("test/sub/x.js"), false);
});

test("presets and --files validation", () => {
  assert.deepEqual(presetForRuntime("node").patterns, [
    "**/*.test.{js,mjs,cjs}",
    "**/*.spec.{js,mjs,cjs}",
  ]);
  assert.deepEqual(presetForRuntime("python3").patterns, ["**/test_*.py", "**/*_test.py"]);
  assert.deepEqual(presetForRuntime("go").patterns, []);
  assert.equal(normalizePattern("tests\\test_*.py"), "tests/test_*.py");
  assert.throws(() => normalizePattern("/abs/*.js"), TestingError);
  assert.throws(() => normalizePattern("C:/abs/*.js"), TestingError);
  assert.throws(() => normalizePattern("../escape/*.js"), TestingError);
  assert.throws(() => normalizePattern("a/../../escape.js"), TestingError);
  assert.throws(() => normalizePattern("   "), TestingError);
});

test("node preset discovers tests, excludes dirs, dedupes, and sorts by byte order", () => {
  const workspace = makeWorkspace({
    "test/b.test.js": "",
    "test/a.test.mjs": "",
    "test/c.spec.cjs": "",
    "src/plain.js": "",
    "node_modules/pkg/x.test.js": "",
    "dist/y.test.js": "",
    "build/z.test.js": "",
    "coverage/c.test.js": "",
    ".git/g.test.js": "",
  });
  try {
    const targets = discoverTargets({ workspace, runtime: "node" });
    assert.deepEqual(targets, ["test/a.test.mjs", "test/b.test.js", "test/c.spec.cjs"]);
    const deduped = discoverTargets({
      workspace,
      runtime: "node",
      files: ["test/*.test.js", "**/a.test.mjs", "test/*.test.js"],
    });
    assert.deepEqual(deduped, ["test/a.test.mjs", "test/b.test.js"]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("python preset discovers test files and excludes venv dirs", () => {
  const workspace = makeWorkspace({
    "tests/test_a.py": "",
    "tests/b_test.py": "",
    "tests/helper.py": "",
    ".venv/test_v.py": "",
    "venv/x_test.py": "",
    "__pycache__/test_c.py": "",
    ".tox/test_t.py": "",
  });
  try {
    const targets = discoverTargets({ workspace, runtime: "python" });
    assert.deepEqual(targets, ["tests/b_test.py", "tests/test_a.py"]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("empty discovery and unsupported runtime fail with clear codes", () => {
  const workspace = makeWorkspace({ "README.md": "x" });
  try {
    assert.throws(
      () => discoverTargets({ workspace, runtime: "node" }),
      (err: unknown) => err instanceof TestingError && err.code === "NO_TEST_TARGETS",
    );
    assert.throws(
      () => discoverTargets({ workspace, runtime: "go" }),
      (err: unknown) => err instanceof TestingError && err.code === "INVALID_REQUEST",
    );
    assert.throws(
      () => discoverTargets({ workspace, runtime: "cobol", files: ["*.js"] }),
      (err: unknown) => err instanceof TestingError && err.code === "INVALID_REQUEST",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("symlinked directories are not followed", () => {
  const outside = makeWorkspace({ "leak.test.js": "" });
  const workspace = makeWorkspace({ "test/a.test.js": "" });
  try {
    try {
      fs.symlinkSync(outside, path.join(workspace, "link"), "junction");
    } catch {
      return; // symlinks unavailable on this platform/user
    }
    const targets = discoverTargets({ workspace, runtime: "node" });
    assert.deepEqual(targets, ["test/a.test.js"]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
