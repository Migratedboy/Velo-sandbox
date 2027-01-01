import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Sandbox } from "../sdk/typescript/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const example = join(repoRoot, "examples", "task-cli");
const endpoint = process.env.SB_ENDPOINT ?? "tcp://127.0.0.1:7522";
const token = process.env.SB_TOKEN ?? "";
const secretName = process.env.SB_TEST_SECRET ?? "";
const workspace = mkdtempSync(join(tmpdir(), "sb-mini-project-"));
const volumeHost = mkdtempSync(join(tmpdir(), "sb-mini-volume-"));
writeFileSync(join(volumeHost, "note.txt"), "volume-hello\n");

function step(message) {
  console.log("[mini] " + message);
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

let sb;
try {
  cpSync(example, workspace, { recursive: true });
  sb = new Sandbox({ workspace, runtime: "node", endpoint, token, timeoutMs: 30000 });

  // 1. Run the project test suite inside the sandbox.
  const tests = await sb.run(
    "require('node:child_process').execFileSync(process.execPath, ['--test'], { stdio: 'inherit' })",
  );
  check(tests.exitCode === 0, `sandbox tests failed: exit=${tests.exitCode}\n${tests.stdout}\n${tests.stderr}`);
  check(/pass 7/.test(tests.stdout), `unexpected test output: ${tests.stdout}`);
  step("project tests pass inside the sandbox");

  // Let the warm pool finish refilling after the first run.
  await new Promise((resolveSleep) => setTimeout(resolveSleep, 800));

  // 2. Use the project CLI to write a task file inside the sandbox.
  const add = await sb.run(
    "require('node:child_process').execFileSync(process.execPath, ['bin/task.js', 'add', 'Ship mini project', '--priority', 'high', '--file', 'tasks.json'], { stdio: 'inherit' })",
  );
  check(add.exitCode === 0, `task add failed: ${add.stderr}`);
  check(add.stdout.includes("Added task 1: Ship mini project"), `unexpected add output: ${add.stdout}`);
  check(add.warmHit === true, "expected a warm worker hit on the second run");
  const list = await sb.run(
    "require('node:child_process').execFileSync(process.execPath, ['bin/task.js', 'list', '--file', 'tasks.json'], { stdio: 'inherit' })",
  );
  check(list.stdout.includes("[ ] (high) Ship mini project"), `unexpected list output: ${list.stdout}`);
  step("CLI writes tasks.json in the sandbox and reuses the warm worker");

  // 3. The host workspace stays unchanged until commit.
  check(!existsSync(join(workspace, "tasks.json")), "host workspace changed before commit");
  const diff = await sb.diff();
  const added = diff.files.find((file) => file.path === "tasks.json");
  check(
    added && added.change === "added" && added.content.includes("Ship mini project"),
    `unexpected diff: ${JSON.stringify(diff.files)}`,
  );
  step("diff lists tasks.json without touching the host");

  // 4. A volume reads and writes the host directory and stays out of diffs.
  const volRun = await sb.run(
    "const fs = require('node:fs'); process.stdout.write(fs.readFileSync('vol/note.txt')); fs.writeFileSync('vol/out.txt', 'from-sandbox\\n');",
    { volumes: [{ hostPath: volumeHost, sandboxPath: "vol" }] },
  );
  check(volRun.exitCode === 0, `volume run failed: exit=${volRun.exitCode} stderr=${volRun.stderr}`);
  check(volRun.stdout.trim() === "volume-hello", `unexpected volume content: ${volRun.stdout}`);
  check(
    !volRun.fileDiffs.some((file) => file.path === "vol" || file.path.startsWith("vol/")),
    `volume mountpoint leaked into diff: ${JSON.stringify(volRun.fileDiffs)}`,
  );
  check(readFileSync(join(volumeHost, "out.txt"), "utf8") === "from-sandbox\n", "volume write did not reach host");
  step("volume read/write works and stays out of diffs");

  // 5. Secrets are injected and redacted when the daemon has a secrets file.
  if (secretName) {
    const sec = await sb.run(`console.log('secret=' + process.env.SANDBOX_SECRET_${secretName})`, {
      secrets: [secretName],
    });
    check(sec.exitCode === 0, `secret run failed: ${sec.stderr}`);
    check(sec.stdout.trim() === "secret=***", `secret was not redacted: ${sec.stdout}`);
    step("secret injection and redaction work");
  }

  // 6. Streaming run.
  const stdoutChunks = [];
  const stderrChunks = [];
  const streamed = await sb.runStream("console.log('stream-out'); console.error('stream-err')", {
    onStdout: (data) => stdoutChunks.push(data),
    onStderr: (data) => stderrChunks.push(data),
  });
  check(streamed.stdout.includes("stream-out") && streamed.stderr.includes("stream-err"), "streamed output mismatch");
  check(stdoutChunks.join("").includes("stream-out"), "stdout callback did not fire");
  check(stderrChunks.join("").includes("stream-err"), "stderr callback did not fire");
  step("runStream callbacks and accumulated output work");

  // 7. Commit writes the change to the host and destroys the sandbox.
  const committed = await sb.commit();
  check(committed.files.some((file) => file.path === "tasks.json"), "commit result is missing tasks.json");
  check(
    !committed.files.some((file) => file.path === "vol" || file.path.startsWith("vol/")),
    `volume path leaked into commit: ${JSON.stringify(committed.files)}`,
  );
  check(sb.id === undefined, "sandbox id was not cleared after commit");
  const saved = JSON.parse(readFileSync(join(workspace, "tasks.json"), "utf8"));
  check(saved.tasks[0].title === "Ship mini project" && saved.tasks[0].priority === "high", "committed task mismatch");
  check(!existsSync(join(workspace, "vol")), "volume mountpoint directory was committed to host");
  const hostTests = execFileSync(process.execPath, ["--test"], { cwd: workspace, encoding: "utf8" });
  check(/pass 7/.test(hostTests), "host tests failed after commit");
  step("commit applied tasks.json and host tests pass");

  console.log("LIVE_MINI_PROJECT_OK");
} finally {
  try {
    await sb?.kill();
  } catch {
    // best effort cleanup
  }
  rmSync(workspace, { recursive: true, force: true });
  rmSync(volumeHost, { recursive: true, force: true });
}
