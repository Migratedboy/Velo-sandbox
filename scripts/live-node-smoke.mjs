import assert from "node:assert/strict";
import { Sandbox } from "../sdk/typescript/dist/index.js";

const endpoint = process.env.SB_ENDPOINT ?? "tcp://127.0.0.1:7522";
const token = process.env.SB_TOKEN ?? "testtoken";
const workspace = process.env.SB_WORKSPACE ?? "/tmp/sb-ws";
const secretPath = process.env.SB_SECRET ?? "/home/yash/sb-secret.env";
const base = { endpoint, token, workspace, pathStyle: "posix", runtime: "node" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const code = `
const fs = require('node:fs');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
fs.writeFileSync('node-out.txt', 'node ' + process.version + '\\n');
const spawnPipe = spawnSync(process.execPath, ['-e', "console.log('piped-child-ok')"], { stdio: 'pipe', encoding: 'utf8' });
console.log('spawn_pipe_status=' + spawnPipe.status);
console.log('spawn_pipe_stdout=' + String(spawnPipe.stdout || '').trim());
console.log('spawn_pipe_error=' + (spawnPipe.error ? spawnPipe.error.code : 'none'));
(async () => {
  const netResult = await new Promise((resolve) => {
    let timer;
    const finish = (value) => { clearTimeout(timer); resolve(value); };
    const req = http.get('http://1.1.1.1', () => finish('ALLOWED'));
    req.on('error', (e) => finish('BLOCKED:' + (e.code || e.message)));
    timer = setTimeout(() => { req.destroy(); finish('TIMEOUT'); }, 1500);
  });
  let secretResult;
  try {
    fs.readFileSync(${JSON.stringify(secretPath)}, 'utf8');
    secretResult = 'ALLOWED';
  } catch (e) {
    secretResult = 'BLOCKED:' + (e.code || e.message);
  }
  const localEnv = fs.readFileSync('.env', 'utf8').trim();
  console.log('node-ok version=' + process.version + ' uid=' + process.getuid());
  console.log('net=' + netResult);
  console.log('secret=' + secretResult);
  console.log('local_env=' + localEnv);
})();
`;

const sb = new Sandbox(base);
const first = await sb.run(code, { timeoutMs: 6000 });
assert.equal(first.exitCode, 0, first.stderr);
assert.match(first.stdout, /node-ok version=v\d+\.\d+\.\d+ uid=0/);
assert.match(first.stdout, /net=BLOCKED:(EPERM|EACCES)/);
assert.match(first.stdout, /spawn_pipe_status=0/);
assert.match(first.stdout, /spawn_pipe_stdout=piped-child-ok/);
assert.match(first.stdout, /spawn_pipe_error=none/);
assert.match(first.stdout, /secret=BLOCKED:(EACCES|EPERM)/);
assert.match(first.stdout, /local_env=LOCAL_OK/);
const outDiff = first.fileDiffs.find((d) => d.path === "node-out.txt");
assert.equal(outDiff?.change, "added");
assert.match(outDiff?.content ?? "", /^node v\d+/);
console.log("[ok] node first run", JSON.stringify({
  exitCode: first.exitCode,
  durationMs: first.durationMs,
  warmHit: first.warmHit,
  stdout: first.stdout.trim().split("\n"),
  diffs: first.fileDiffs.map((d) => `${d.change}:${d.path}`),
}));

const warmSamples = [];
const warmSeen = [];
for (let i = 0; i < 10; i++) {
  await sleep(350);
  const r = await sb.run("console.log('warm-node')", { timeoutMs: 5000 });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.stdout.trim(), "warm-node");
  warmSamples.push(r.durationMs);
  warmSeen.push(r.warmHit);
}
const sortedWarm = [...warmSamples].sort((a, b) => a - b);
const warmHits = warmSeen.filter(Boolean).length;
console.log("[ok] node warm runs", JSON.stringify({
  warmHits,
  warmSeen,
  minMs: +sortedWarm[0].toFixed(3),
  medianMs: +sortedWarm[Math.floor(sortedWarm.length / 2)].toFixed(3),
  maxMs: +sortedWarm[sortedWarm.length - 1].toFixed(3),
}));
assert.ok(warmHits >= 9, `expected at least 9/10 warm hits, got ${warmHits}`);

const committed = await sb.commit();
assert.ok(committed.files.some((f) => f.path === "node-out.txt" && f.change === "added"));
assert.equal(sb.id, undefined);
console.log("[ok] node commit", JSON.stringify(committed.files.map((f) => `${f.change}:${f.path}`)));
console.log("LIVE_NODE_SMOKE_OK");
