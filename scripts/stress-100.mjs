import assert from "node:assert/strict";
import { Sandbox } from "../sdk/typescript/dist/index.js";

const endpoint = process.env.SB_ENDPOINT ?? "tcp://127.0.0.1:7522";
const token = process.env.SB_TOKEN ?? "testtoken";
const workspace = process.env.SB_WORKSPACE ?? "/tmp/sb-stress";
const total = Number(process.env.SB_SANDBOXES ?? "100");
if (!Number.isInteger(total) || total < 1) {
  console.error("SB_SANDBOXES must be a positive integer");
  process.exit(2);
}
const base = { endpoint, token, workspace, pathStyle: "posix", runtime: "bash" };

const workers = Array.from({ length: total }, (_, i) => {
  const id = String(i).padStart(3, "0");
  const code = [
    "set -e",
    `printf 'worker-${id}\\n' > stress-${id}.txt`,
    `printf 'worker-${id}\\n'`,
    "test -f base.txt && echo base-ok",
  ].join("\n");
  return { id, sb: new Sandbox(base), code };
});

const started = Date.now();
const settled = await Promise.allSettled(
  workers.map(async ({ id, sb, code }) => {
    const result = await sb.run(code, { timeoutMs: 15000 });
    return { id, result };
  }),
);

const failures = [];
const results = [];
for (let i = 0; i < settled.length; i++) {
  const { id } = workers[i];
  const outcome = settled[i];
  if (outcome.status === "rejected") {
    failures.push({ id, error: String(outcome.reason?.message ?? outcome.reason) });
    continue;
  }
  const { result } = outcome.value;
  const diff = result.fileDiffs.length === 1 ? result.fileDiffs[0] : undefined;
  if (result.exitCode !== 0) {
    failures.push({ id, error: `exit ${result.exitCode}: ${result.stderr.slice(0, 160)}` });
  } else if (result.stdout !== `worker-${id}\nbase-ok\n`) {
    failures.push({ id, error: `unexpected stdout: ${JSON.stringify(result.stdout)}` });
  } else if (!diff || diff.path !== `stress-${id}.txt` || diff.change !== "added" || diff.content !== `worker-${id}\n`) {
    failures.push({ id, error: `bad diff: ${JSON.stringify(result.fileDiffs)}` });
  } else {
    results.push({ id, sandboxId: result.sandboxId, durationMs: result.durationMs });
  }
}

// Every worker must get its own isolated write layer.
const uniqueIds = new Set(results.map((r) => r.sandboxId)).size;
if (uniqueIds !== results.length) failures.push({ error: `sandbox ids not unique: ${uniqueIds}/${results.length}` });

// Discard all sandboxes in parallel and verify cleanup.
const kills = await Promise.allSettled(workers.map(({ sb }) => sb.kill()));
const killFailures = kills.filter((k) => k.status === "rejected");
if (killFailures.length > 0) failures.push({ error: `${killFailures.length} kill calls failed` });

const wallMs = Date.now() - started;
const samples = results.map((r) => r.durationMs).sort((a, b) => a - b);
const pct = (p) => samples[Math.min(samples.length - 1, Math.floor(samples.length * p))];
const summary = {
  total,
  succeeded: results.length,
  failed: failures.length,
  uniqueSandboxIds: uniqueIds,
  wallMs,
  workerLatencyMs: samples.length
    ? {
        min: +samples[0].toFixed(3),
        median: +pct(0.5).toFixed(3),
        p95: +pct(0.95).toFixed(3),
        max: +samples[samples.length - 1].toFixed(3),
      }
    : null,
  failures: failures.slice(0, 10),
};
console.log(JSON.stringify(summary, null, 2));
assert.equal(failures.length, 0, `stress test had ${failures.length} failure(s)`);
assert.equal(results.length, total, `expected ${total} successful sandboxes, got ${results.length}`);
console.log(`STRESS_${total}_OK`);
