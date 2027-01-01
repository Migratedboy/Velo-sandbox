import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  buildCommandProgram,
  CommandBuildError,
  normalizeRuntimeName,
  parseShellWords,
} from "../src/testing/wrappers.js";

test("parseShellWords handles quotes, escapes, empty args, and literal operators", () => {
  assert.deepEqual(parseShellWords("echo hello world"), ["echo", "hello", "world"]);
  assert.deepEqual(parseShellWords(`echo "hello world" 'a b'`), ["echo", "hello world", "a b"]);
  assert.deepEqual(parseShellWords(`cmd "" ''`), ["cmd", "", ""]);
  assert.deepEqual(parseShellWords(`cmd a\\ b`), ["cmd", "a b"]);
  assert.deepEqual(parseShellWords(`cmd "a\\"b" 'c'\\''d'`), ["cmd", 'a"b', "c'd"]);
  assert.deepEqual(parseShellWords("echo hi | cat > out; rm -rf /"), ["echo", "hi", "|", "cat", ">", "out;", "rm", "-rf", "/"]);
  assert.deepEqual(parseShellWords("  spaced\targs\n"), ["spaced", "args"]);
  assert.deepEqual(parseShellWords(`"a\\nb"`), ["a\\nb"]);
  assert.deepEqual(parseShellWords(`"line\\\ncont"`), ["linecont"]);
  assert.throws(() => parseShellWords(`echo "open`), CommandBuildError);
  assert.throws(() => parseShellWords("echo 'open"), CommandBuildError);
  assert.throws(() => parseShellWords("echo trailing\\"), CommandBuildError);
});

test("normalizeRuntimeName and buildCommandProgram validation", () => {
  assert.equal(normalizeRuntimeName("node22"), "node");
  assert.equal(normalizeRuntimeName("python3"), "python");
  assert.equal(normalizeRuntimeName("rustc"), "rust");
  assert.throws(() => normalizeRuntimeName("cobol"), CommandBuildError);
  assert.throws(() => buildCommandProgram("node", []), CommandBuildError);
  assert.throws(() => buildCommandProgram("node", ["echo", "bad\0arg"]), CommandBuildError);
  assert.throws(() => buildCommandProgram("cobol", ["echo"]), CommandBuildError);
  const huge = ["x".repeat(600000), "y".repeat(600000)];
  assert.throws(() => buildCommandProgram("node", huge), CommandBuildError);
});

const hostile = ["a b", "'", '"', "$(touch pwned)", "`id`", "line1\nline2", "; rm -rf /", "*", "unicode-😀", "back\\slash"];

test("node command wrapper keeps hostile argv in child argv and propagates exit codes", () => {
  const argv = [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...hostile];
  const code = buildCommandProgram("node", argv);
  assert.match(code, /spawnSync/);
  assert.doesNotMatch(code, /execSync|exec\(/);
  const result = spawnSync(process.execPath, ["-"], { input: code, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout) as string[], hostile);

  const exitCode = buildCommandProgram("node", [process.execPath, "-e", "process.exit(7)"]);
  const exitResult = spawnSync(process.execPath, ["-"], { input: exitCode, encoding: "utf8" });
  assert.equal(exitResult.status, 7);

  const missing = buildCommandProgram("node", ["/nonexistent-sb-command-xyz"]);
  const missingResult = spawnSync(process.execPath, ["-"], { input: missing, encoding: "utf8" });
  assert.equal(missingResult.status, 127);
  assert.match(missingResult.stderr, /sb test:/);
});

test("python and bash wrappers keep hostile argv where tools exist", (t) => {
  const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (python.error || python.status !== 0) {
    t.skip("python3 not found");
  } else {
    const argv = ["python3", "-c", "import json,sys; print(json.dumps(sys.argv[1:]))", ...hostile];
    const code = buildCommandProgram("python", argv);
    const result = spawnSync("python3", ["-"], { input: code, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout) as string[], hostile);
    const exitResult = spawnSync("python3", ["-"], {
      input: buildCommandProgram("python", ["python3", "-c", "raise SystemExit(5)"]),
      encoding: "utf8",
    });
    assert.equal(exitResult.status, 5);
  }

  const bash = spawnSync("bash", ["--version"], { encoding: "utf8" });
  if (bash.error || bash.status !== 0) {
    t.skip("bash not found");
  } else {
    const argv = ["printf", "%s\\0", ...hostile];
    const code = buildCommandProgram("bash", argv);
    const result = spawnSync("bash", ["-s"], { input: code, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.replace(/\0$/, "").split("\0"), hostile);
    const exitResult = spawnSync("bash", ["-s"], {
      input: buildCommandProgram("bash", ["bash", "-c", "exit 9"]),
      encoding: "utf8",
    });
    assert.equal(exitResult.status, 9);
  }
});
