import { Sandbox } from "../sdk/typescript/dist/index.js";

const endpoint = process.env.SB_ENDPOINT ?? "tcp://127.0.0.1:7522";
const token = process.env.SB_TOKEN ?? "testtoken";
const workspace = process.env.SB_WORKSPACE ?? "/tmp/sb-ws";
const base = { endpoint, token, workspace, pathStyle: "posix", runtime: "bash" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  return {
    n: sorted.length,
    minMs: +sorted[0].toFixed(3),
    medianMs: +q(0.5).toFixed(3),
    p95Ms: +q(0.95).toFixed(3),
    maxMs: +sorted[sorted.length - 1].toFixed(3),
  };
}

// Warm path: one sandbox, pre-warmed worker consumed after each sleep.
const warm = new Sandbox(base);
const coldFirst = await warm.run("echo warmup", { timeoutMs: 5000 });
const warmSamples = [];
let warmHits = 0;
for (let i = 0; i < 30; i++) {
  await sleep(180);
  const r = await warm.run("echo ok", { timeoutMs: 5000 });
  if (r.exitCode !== 0) throw new Error(`warm run failed: ${r.stderr}`);
  warmSamples.push(r.durationMs);
  if (r.warmHit) warmHits++;
}
await warm.kill();

// Cold path: a fresh sandbox for each run (includes overlay setup and helper start).
const coldSamples = [];
for (let i = 0; i < 10; i++) {
  const sb = new Sandbox(base);
  const r = await sb.run("echo cold", { timeoutMs: 5000 });
  if (r.exitCode !== 0) throw new Error(`cold run failed: ${r.stderr}`);
  coldSamples.push(r.durationMs);
  await sb.kill();
}

console.log(JSON.stringify({
  firstRunMs: +coldFirst.durationMs.toFixed(3),
  warm: { ...stats(warmSamples), warmHits, samples: warmSamples.map((n) => +n.toFixed(3)) },
  cold: { ...stats(coldSamples), samples: coldSamples.map((n) => +n.toFixed(3)) },
  warnings: coldFirst.warnings,
}, null, 2));
