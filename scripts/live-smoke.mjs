import assert from "node:assert/strict";
import { Sandbox, SandboxError } from "../sdk/typescript/dist/index.js";

const endpoint = process.env.SB_ENDPOINT ?? "tcp://127.0.0.1:7522";
const token = process.env.SB_TOKEN ?? "testtoken";
const workspace = process.env.SB_WORKSPACE ?? "/tmp/sb-ws";
const secretPath = process.env.SB_SECRET ?? "/home/yash/sb-secret.env";
const base = { endpoint, token, workspace, pathStyle: "posix" };
const log = (name, data) => console.log(`[ok] ${name}`, JSON.stringify(data));

// 1. Overlay writes + file diffs + warm pool + commit.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  const code = `set -e
printf 'changed-a\\n' > a.txt
printf 'new-file\\n' > new.txt
rm b.txt
mkdir -p out
printf 'nested\\n' > out/d.txt
echo "stdout-ok"
echo "stderr-ok" >&2
`;
  const r1 = await sb.run(code, { timeoutMs: 5000 });
  assert.equal(r1.exitCode, 0, r1.stderr);
  assert.equal(r1.stdout.trim(), "stdout-ok");
  assert.equal(r1.stderr.trim(), "stderr-ok");
  assert.equal(r1.timedOut, false);
  assert.equal(r1.warmHit, false);
  assert.ok(Array.isArray(r1.warnings), "warnings must be an array");
  assert.ok(
    !r1.warnings.some((w) => w.includes("cgroup v2")),
    `unexpected cgroup fallback warning: ${r1.warnings.join("; ")}`,
  );
  const byPath = Object.fromEntries(r1.fileDiffs.map((d) => [d.path, d]));
  assert.equal(byPath["a.txt"]?.change, "modified");
  assert.equal(byPath["a.txt"]?.content, "changed-a\n");
  assert.equal(byPath["new.txt"]?.change, "added");
  assert.equal(byPath["b.txt"]?.change, "deleted");
  assert.equal(byPath["out/d.txt"]?.change, "added");
  log("basic run", {
    durationMs: r1.durationMs,
    warmHit: r1.warmHit,
    diffs: r1.fileDiffs.map((d) => `${d.change}:${d.path}`),
    warnings: r1.warnings,
  });

  await new Promise((resolve) => setTimeout(resolve, 350));
  const r2 = await sb.run("echo warm-$((1+1))", { timeoutMs: 5000 });
  assert.equal(r2.exitCode, 0, r2.stderr);
  assert.equal(r2.stdout.trim(), "warm-2");
  assert.equal(r2.warmHit, true, "second run should hit the warm pool");
  assert.equal(r2.fileDiffs.length, 4, "fileDiffs are cumulative pending changes in the sandbox");
  log("warm run", { durationMs: r2.durationMs, warmHit: r2.warmHit });

  const r3 = await sb.run("cat a.txt; test ! -e b.txt && echo b-gone; cat out/d.txt", { timeoutMs: 5000 });
  assert.equal(r3.exitCode, 0, r3.stderr);
  assert.equal(r3.stdout, "changed-a\nb-gone\nnested\n");

  const d = await sb.diff();
  assert.deepEqual(
    d.files.map((f) => f.path).sort(),
    ["a.txt", "b.txt", "new.txt", "out/d.txt"],
  );
  const committed = await sb.commit();
  assert.equal(sb.id, undefined);
  log("commit", { files: committed.files.map((f) => `${f.change}:${f.path}`) });
}

// 2. kill() discards writes and leaves the committed host state intact.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  const r = await sb.run("printf 'should-not-persist\\n' > a.txt; echo temp > temp.txt", { timeoutMs: 5000 });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.ok(r.fileDiffs.some((f) => f.path === "a.txt" && f.change === "modified"));
  await sb.kill();

  const check = new Sandbox({ ...base, runtime: "bash" });
  const rc = await check.run("cat a.txt; test ! -e temp.txt && echo no-temp", { timeoutMs: 5000 });
  assert.equal(rc.exitCode, 0, rc.stderr);
  assert.equal(rc.stdout, "changed-a\nno-temp\n");
  await check.kill();
  log("rollback", { action: "kill discarded writes" });
}

// 3. Network, host secret, host /tmp, and /proc checks from Python.
{
  const sb = new Sandbox({ ...base, runtime: "python" });
  const py = `
import errno, os, socket
def check(label, fn):
    try:
        fn()
        print(label + ":ALLOWED")
    except OSError as e:
        name = "EPERM" if e.errno == errno.EPERM else "EACCES" if e.errno == errno.EACCES else "ENOENT" if e.errno == errno.ENOENT else str(e.errno)
        print(label + ":BLOCKED:" + name)
check("network", lambda: socket.socket())
check("secret_env", lambda: open(${JSON.stringify(secretPath)}).read())
check("host_tmp", lambda: open("/tmp/host-tmp-probe", "w").write("x"))
check("proc_ok", lambda: open("/proc/self/status").read())
print("uid:" + str(os.getuid()))
print("secret_inside_workspace", open(".env").read().strip())
`;
  const r = await sb.run(py, { timeoutMs: 5000 });
  assert.equal(r.exitCode, 0, r.stderr);
  log("security python", { stdout: r.stdout.trim().split("\n") });
  assert.match(r.stdout, /network:BLOCKED:EPERM/);
  assert.match(r.stdout, /secret_env:BLOCKED:(EACCES|EPERM)/);
  assert.match(r.stdout, /host_tmp:BLOCKED:(EACCES|EPERM)/);
  assert.match(r.stdout, /proc_ok:ALLOWED/);
  assert.match(r.stdout, /uid:0/);
  assert.match(r.stdout, /secret_inside_workspace LOCAL_OK/);
  await sb.kill();
}

// 4. mount syscall is blocked; the runtime runs under the PID 1 helper in its PID namespace.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  const r = await sb.run(
    `mount -t tmpfs tmpfs /mnt 2>&1; echo "mount_rc=$?"; printf 'pid1='; cat /proc/1/cmdline; echo; echo "pid=$$"`,
    { timeoutMs: 5000 },
  );
  assert.equal(r.exitCode, 0);
  log("mount + pid1", { stdout: r.stdout.trim().split("\n") });
  assert.match(r.stdout, /mount_rc=[1-9]/);
  assert.match(r.stdout, /pid1=[^\n]*__sandbox-child/);
  const pidMatch = /pid=(\d+)/.exec(r.stdout);
  assert.ok(pidMatch && Number(pidMatch[1]) > 1, "runtime should be a child of the PID 1 helper");
  await sb.kill();
}

// 5. Wall-clock timeout kills the namespace.
{
  const sb = new Sandbox({ ...base, runtime: "python" });
  const r = await sb.run("import time\ntime.sleep(10)\nprint('never')", { timeoutMs: 350 });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, 124);
  assert.ok(r.durationMs < 2500, `timeout took too long: ${r.durationMs} ms`);
  log("timeout", { durationMs: r.durationMs, exitCode: r.exitCode, timedOut: r.timedOut });
  await sb.kill();
}

// 6. Process cap: a 200-child fork loop must be stopped by RLIMIT_NPROC or timeout.
{
  const sb = new Sandbox({ ...base, runtime: "python" });
  const py = `
import subprocess, time
started = 0
try:
    for _ in range(200):
        try:
            subprocess.Popen(["sleep", "30"])
            started += 1
        except OSError as e:
            print("spawn_failed_at", started, "errno", e.errno, flush=True)
            break
    print("started", started, flush=True)
    time.sleep(10)
except Exception as e:
    print("error", repr(e), flush=True)
`;
  const r = await sb.run(py, { timeoutMs: 3000 });
  const match = /started (\d+)/.exec(r.stdout);
  const started = match ? Number(match[1]) : 0;
  log("process cap", {
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    started,
    stdout: r.stdout.trim().split("\n").slice(0, 5),
    stderr: r.stderr.trim().slice(0, 200),
  });
  // With cgroup pids.max this stops before 200. Without cgroup, the shared
  // RLIMIT_NPROC fallback leaves room for parallel sandboxes, so the timeout stops it.
  assert.ok(r.timedOut || started < 200, "fork loop neither hit the process cap nor timed out");
  assert.ok(started > 0, "expected the fork loop to start at least one child");
  await sb.kill();
}

// 7. cwd traversal is rejected.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  await assert.rejects(
    () => sb.run("echo nope", { cwd: "../" }),
    (err) => err instanceof SandboxError && err.code === "INVALID_REQUEST",
  );
  log("cwd escape rejected", { code: "INVALID_REQUEST" });
}

console.log("LIVE_SMOKE_OK");
