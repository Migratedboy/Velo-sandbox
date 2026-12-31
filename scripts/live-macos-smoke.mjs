import assert from "node:assert/strict";
import { Sandbox, SandboxError } from "../sdk/typescript/dist/index.js";

const endpoint = process.env.SB_ENDPOINT;
const token = process.env.SB_TOKEN;
const workspace = process.env.SB_WORKSPACE ?? "/tmp/sb-ws";
const secretPath = process.env.SB_SECRET ?? (process.env.HOME + "/sb-secret-macos.env");
const base = { workspace, pathStyle: "posix" };
if (endpoint) base.endpoint = endpoint;
if (token) base.token = token;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 1. Basic bash run: writes, diffs, warm pool, commit.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  const code = `set -e
printf 'changed-a\n' > a.txt
printf 'new-file\n' > new.txt
rm b.txt
mkdir -p out
printf 'nested\n' > out/d.txt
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
  const byPath = Object.fromEntries(r1.fileDiffs.map((d) => [d.path, d]));
  assert.equal(byPath["a.txt"]?.change, "modified");
  assert.equal(byPath["a.txt"]?.content, "changed-a\n");
  assert.equal(byPath["new.txt"]?.change, "added");
  assert.equal(byPath["b.txt"]?.change, "deleted");
  assert.equal(byPath["out/d.txt"]?.change, "added");
  console.log("[ok] basic run", JSON.stringify({ durationMs: r1.durationMs, warmHit: r1.warmHit, warnings: r1.warnings }));

  await sleep(350);
  const r2 = await sb.run("echo warm-$((1+1))", { timeoutMs: 5000 });
  assert.equal(r2.exitCode, 0, r2.stderr);
  assert.equal(r2.stdout.trim(), "warm-2");
  assert.equal(r2.warmHit, true, "second run should hit the warm pool");
  assert.equal(r2.fileDiffs.length, 4);
  console.log("[ok] warm run", JSON.stringify({ durationMs: r2.durationMs, warmHit: r2.warmHit }));

  const r3 = await sb.run("cat a.txt; test ! -e b.txt && echo b-gone; cat out/d.txt", { timeoutMs: 5000 });
  assert.equal(r3.exitCode, 0, r3.stderr);
  assert.equal(r3.stdout, "changed-a\nb-gone\nnested\n");

  const d = await sb.diff();
  assert.deepEqual(d.files.map((f) => f.path).sort(), ["a.txt", "b.txt", "new.txt", "out/d.txt"]);
  const committed = await sb.commit();
  assert.equal(sb.id, undefined);
  console.log("[ok] commit", JSON.stringify(committed.files.map((f) => `${f.change}:${f.path}`)));
}

// 2. kill() discards writes.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  const r = await sb.run("printf 'should-not-persist\n' > a.txt; echo temp > temp.txt", { timeoutMs: 5000 });
  assert.equal(r.exitCode, 0, r.stderr);
  await sb.kill();

  const check = new Sandbox({ ...base, runtime: "bash" });
  const rc = await check.run("cat a.txt; test ! -e temp.txt && echo no-temp", { timeoutMs: 5000 });
  assert.equal(rc.exitCode, 0, rc.stderr);
  assert.equal(rc.stdout, "changed-a\nno-temp\n");
  await check.kill();
  console.log("[ok] rollback");
}

// 3. Security: network, host secret, host tmp, proc.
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
check("network", lambda: socket.create_connection(("1.1.1.1", 80), timeout=2))
try:
    check("secret_env", lambda: open(${JSON.stringify(secretPath)}).read())
except Exception as e:
    print("secret_env:BLOCKED:" + str(e))
check("host_tmp", lambda: open("/tmp/host-tmp-probe-macos", "w").write("x"))
check("proc_ok", lambda: open("/proc/self/status").read()) if os.path.exists("/proc/self/status") else print("proc_ok:SKIPPED")
print("secret_inside_workspace", open(".env").read().strip())
`;
  const r = await sb.run(py, { timeoutMs: 5000 });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /network:BLOCKED:/);
  assert.match(r.stdout, /secret_env:BLOCKED:/);
  assert.match(r.stdout, /host_tmp:BLOCKED:/);
  assert.match(r.stdout, /secret_inside_workspace LOCAL_OK/);
  await sb.kill();
  console.log("[ok] security python");
}

// 4. Timeout.
{
  const sb = new Sandbox({ ...base, runtime: "python" });
  const r = await sb.run("import time\ntime.sleep(10)\nprint('never')", { timeoutMs: 350 });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, 124);
  assert.ok(r.durationMs < 2500, `timeout took too long: ${r.durationMs} ms`);
  await sb.kill();
  console.log("[ok] timeout", JSON.stringify({ durationMs: r.durationMs }));
}

// 5. Node runtime: write file, piped spawn, network, secret, commit.
{
  const sb = new Sandbox({ ...base, runtime: "node" });
  const code = `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
fs.writeFileSync('node-out.txt', 'node ' + process.version + '\\n');
const sp = spawnSync(process.execPath, ['-e', "console.log('piped-child-ok')"], { stdio: 'pipe', encoding: 'utf8' });
console.log('spawn_pipe_status=' + sp.status);
console.log('spawn_pipe_stdout=' + String(sp.stdout || '').trim());
console.log('spawn_pipe_error=' + (sp.error ? sp.error.code : 'none'));
(async () => {
  const http = require('node:http');
  const netResult = await new Promise((resolve) => {
    let timer;
    const finish = (v) => { clearTimeout(timer); resolve(v); };
    try {
      const req = http.get('http://1.1.1.1', () => finish('ALLOWED'));
      req.on('error', (e) => finish('BLOCKED:' + (e.code || e.message)));
      timer = setTimeout(() => { req.destroy(); finish('TIMEOUT'); }, 1500);
    } catch (e) { finish('BLOCKED:' + (e.code || e.message)); }
  });
  let secretResult;
  try { fs.readFileSync(${JSON.stringify(secretPath)}, 'utf8'); secretResult = 'ALLOWED'; }
  catch (e) { secretResult = 'BLOCKED:' + (e.code || e.message); }
  const localEnv = fs.readFileSync('.env', 'utf8').trim();
  console.log('node-ok version=' + process.version);
  console.log('net=' + netResult);
  console.log('secret=' + secretResult);
  console.log('local_env=' + localEnv);
})();
`;
  const first = await sb.run(code, { timeoutMs: 6000 });
  console.log("[macos node]", first.stdout.trim());
  assert.equal(first.exitCode, 0, first.stderr);
  assert.match(first.stdout, /node-ok version=v\d+\.\d+\.\d+/);
  assert.match(first.stdout, /net=BLOCKED:/);
  assert.match(first.stdout, /spawn_pipe_status=0/);
  assert.match(first.stdout, /spawn_pipe_stdout=piped-child-ok/);
  assert.match(first.stdout, /spawn_pipe_error=none/);
  assert.match(first.stdout, /secret=BLOCKED:/);
  assert.match(first.stdout, /local_env=LOCAL_OK/);
  const outDiff = first.fileDiffs.find((d) => d.path === "node-out.txt");
  assert.equal(outDiff?.change, "added");

  await sleep(350);
  const warm = await sb.run("console.log('warm-node')", { timeoutMs: 5000 });
  assert.equal(warm.exitCode, 0, warm.stderr);
  assert.equal(warm.stdout.trim(), "warm-node");
  assert.equal(warm.warmHit, true);
  console.log("[ok] node warm", JSON.stringify({ durationMs: warm.durationMs, warmHit: warm.warmHit }));

  const committed = await sb.commit();
  assert.ok(committed.files.some((f) => f.path === "node-out.txt" && f.change === "added"));
  assert.equal(sb.id, undefined);
  console.log("[ok] node commit");
}

// 6. cwd traversal rejected.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  await assert.rejects(
    () => sb.run("echo nope", { cwd: "../" }),
    (err) => err instanceof SandboxError && err.code === "INVALID_REQUEST",
  );
  console.log("[ok] cwd escape rejected");
}

// 7. Secrets injection + redaction.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  const r = await sb.run("echo \"secret=$SANDBOX_SECRET_MACOS_SECRET\"", { secrets: ["MACOS_SECRET"], timeoutMs: 5000 });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /secret=\*\*\*/);
  assert.ok(!r.stdout.includes("TOPSECRET"), "secret value leaked: " + r.stdout);
  await sb.kill();
  console.log("[ok] secrets redaction");
}

// 8. Streaming: chunks arrive during execution.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  const chunks = [];
  const t0 = Date.now();
  const r = await sb.runStream("for i in 1 2 3; do echo \"chunk $i\"; sleep 0.2; done", {
    onStdout: (d) => { chunks.push({ t: Date.now() - t0, d }); },
    timeoutMs: 5000,
  });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(chunks.length, 3, "expected 3 chunks, got " + chunks.length);
  assert.ok(chunks[0].t < r.durationMs, "first chunk should arrive before completion");
  await sb.kill();
  console.log("[ok] streaming", JSON.stringify({ chunks: chunks.length }));
}

// 9. Volumes: host directory is reachable at sandboxPath inside the sandbox.
{
  const volHost = process.env.SB_VOLUME_HOST ?? "/tmp/sb-volhost-macos";
  const sb = new Sandbox({ ...base, runtime: "bash" });
  const r = await sb.run("cat vol/hello.txt", { volumes: [{ hostPath: volHost, sandboxPath: "vol" }], timeoutMs: 5000 });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.stdout.trim(), "volume-hello-macos");
  const w = await sb.run("echo volume-write-ok > vol/written.txt", { volumes: [{ hostPath: volHost, sandboxPath: "vol" }], timeoutMs: 5000 });
  assert.equal(w.exitCode, 0, w.stderr);
  await sb.kill();
  console.log("[ok] volumes read/write");
}

// 10. networkAllow field is accepted.
{
  const sb = new Sandbox({ ...base, runtime: "bash" });
  const r = await sb.run("echo net-allow-ok", { networkAllow: ["localhost:80"], timeoutMs: 5000 });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.stdout.trim(), "net-allow-ok");
  await sb.kill();
  console.log("[ok] networkAllow accepted");
}

console.log("LIVE_MACOS_SMOKE_OK");
