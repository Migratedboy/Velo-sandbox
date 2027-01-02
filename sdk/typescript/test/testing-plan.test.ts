import assert from "node:assert/strict";
import test from "node:test";
import { buildShardEnv, parseEnvAssignments } from "../src/testing/env.js";
import { planShards, resolveCommand, validateShards } from "../src/testing/plan.js";

test("round-robin shard plan matches the documented example", () => {
  const targets = ["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"];
  const plans = planShards(targets, 4);
  assert.deepEqual(
    plans.map((plan) => plan.targets),
    [
      ["t0", "t4", "t8"],
      ["t1", "t5", "t9"],
      ["t2", "t6"],
      ["t3", "t7"],
    ],
  );
  assert.deepEqual(plans.map((plan) => plan.index), [0, 1, 2, 3]);
});

test("shard plan invariants hold for many sizes", () => {
  for (let size = 0; size <= 50; size++) {
    const targets = Array.from({ length: size }, (_, i) => `f${String(i).padStart(3, "0")}.test.js`);
    for (let shards = 1; shards <= 16; shards++) {
      const plans = planShards([...targets].reverse(), shards);
      const all = plans.flatMap((plan) => plan.targets);
      assert.equal(all.length, size);
      assert.deepEqual([...all].sort(), [...targets].sort());
      const counts = plans.map((plan) => plan.targets.length);
      assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
    }
  }
});

test("invalid shard counts are rejected", () => {
  for (const bad of [0, -1, 1.5, 65, Number.NaN]) {
    assert.throws(() => validateShards(bad));
  }
  validateShards(1);
  validateShards(64);
});

test("shard env adds reserved vars on top of user env", () => {
  const env = buildShardEnv({ FOO: "bar" }, 2, 4, ["a.test.js", "b.test.js"]);
  assert.deepEqual(env, {
    FOO: "bar",
    SB_SHARD_INDEX: "2",
    SB_SHARD_TOTAL: "4",
    SB_TEST_TARGETS: "a.test.js\nb.test.js",
  });
  assert.throws(() => parseEnvAssignments(["SB_SHARD_INDEX=1"]));
  assert.throws(() => parseEnvAssignments(["SB_SHARD_TOTAL=1"]));
  assert.throws(() => parseEnvAssignments(["SB_TEST_TARGETS=x"]));
  assert.throws(() => parseEnvAssignments(["1BAD=x"]));
  assert.throws(() => parseEnvAssignments(["NOEQUAL"]));
  assert.throws(() => parseEnvAssignments(["A=a\u0000b"]), /NUL/);
  assert.deepEqual(parseEnvAssignments(["A=b=c", "X="]), { A: "b=c", X: "" });
});

test("resolveCommand handles placeholders, append mode, and --no-targets", () => {
  assert.deepEqual(resolveCommand(["node", "--test"], ["a.js", "b.js"], { noTargets: false, shell: false }), [
    "node",
    "--test",
    "a.js",
    "b.js",
  ]);
  assert.deepEqual(resolveCommand(["pytest", "{targets}"], ["a.py", "b.py"], { noTargets: false, shell: false }), [
    "pytest",
    "a.py",
    "b.py",
  ]);
  assert.deepEqual(
    resolveCommand(["cmd", "{targets}", "--x", "{targets}"], ["a", "b"], { noTargets: false, shell: false }),
    ["cmd", "a", "b", "--x", "a", "b"],
  );
  assert.deepEqual(resolveCommand(["go", "test"], ["a"], { noTargets: true, shell: false }), ["go", "test"]);
  assert.throws(() => resolveCommand(["pytest", "--files={targets}"], ["a.py"], { noTargets: false, shell: false }));
});

test("shell mode produces /bin/sh -c with quoted args and targets", () => {
  const argv = resolveCommand(["echo", "echo hi", "$(whoami)"], ["a b.test.js"], { noTargets: false, shell: true });
  assert.equal(argv[0], "/bin/sh");
  assert.equal(argv[1], "-c");
  assert.equal(argv[2], "'echo' 'echo hi' '$(whoami)' 'a b.test.js'");
  const embedded = resolveCommand(["pytest", "--files={targets}"], ["a.py", "b.py"], {
    noTargets: false,
    shell: true,
  });
  assert.equal(embedded[2], "'pytest' '--files=''a.py' 'b.py'");
});
