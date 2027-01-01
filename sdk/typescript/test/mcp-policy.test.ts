import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  isWithinRoot,
  McpToolError,
  resolveWorkspace,
  validateEnv,
  validateNetworkAllow,
  validateSecrets,
  validateVolumes,
} from "../src/mcp/policy.js";
import type { Policy } from "../src/mcp/types.js";

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function policy(root: string, overrides: Partial<Policy> = {}): Policy {
  return {
    roots: [root],
    readOnly: false,
    allowNetwork: false,
    allowVolume: false,
    autoStart: false,
    autoStartIdleTTL: 600,
    endpoint: "tcp://127.0.0.1:1",
    maxResultBytes: 1048576,
    progressIntervalMs: 100,
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
    assert.fail(`expected ${code}`);
  } catch (err) {
    assert.ok(err instanceof McpToolError, String(err));
    assert.equal(err.code, code);
  }
}

test("isWithinRoot handles posix and windows path rules", () => {
  assert.equal(isWithinRoot("/root/app", "/root/app", "linux"), true);
  assert.equal(isWithinRoot("/root/app", "/root/app/sub/file.txt", "linux"), true);
  assert.equal(isWithinRoot("/root/app", "/root/application", "linux"), false);
  assert.equal(isWithinRoot("/root/app", "/root/app/../application", "linux"), false);
  assert.equal(isWithinRoot("/root/app", "/root/app/..", "linux"), false);
  assert.equal(isWithinRoot("/root/app", "/other", "linux"), false);

  assert.equal(isWithinRoot("C:\\Root\\App", "c:\\root\\app", "win32"), true);
  assert.equal(isWithinRoot("C:\\Root\\App", "C:\\Root\\App\\sub\\x.txt", "win32"), true);
  assert.equal(isWithinRoot("C:\\Root\\App", "C:\\Root\\Application", "win32"), false);
  assert.equal(isWithinRoot("C:\\Root\\App", "D:\\Root\\App", "win32"), false);
  assert.equal(isWithinRoot("C:\\Root\\App", "C:\\Root\\App\\..\\Other", "win32"), false);
  assert.equal(isWithinRoot("\\\\wsl.localhost\\Ubuntu\\home\\me", "\\\\WSL.LOCALHOST\\ubuntu\\home\\me\\proj", "win32"), true);
  assert.equal(isWithinRoot("\\\\wsl.localhost\\Ubuntu\\home\\me", "\\\\wsl.localhost\\Ubuntu\\home\\other", "win32"), false);
});

test("resolveWorkspace accepts root and children, rejects outside/missing/symlink escape", () => {
  const root = tempDir("sb-mcp-ws-");
  const outside = tempDir("sb-mcp-out-");
  const sub = path.join(root, "sub");
  fs.mkdirSync(sub);
  const link = path.join(root, "escape");
  let linked = false;
  try {
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    linked = true;
  } catch {
    linked = false;
  }
  try {
    const p = policy(root);
    assert.equal(resolveWorkspace(p), root);
    assert.equal(resolveWorkspace(p, sub), sub);
    expectCode(() => resolveWorkspace(p, path.join(root, "..", path.basename(outside))), "POLICY_DENIED");
    expectCode(() => resolveWorkspace(p, outside), "POLICY_DENIED");
    expectCode(() => resolveWorkspace(p, path.join(root, "missing")), "WORKSPACE_NOT_FOUND");
    if (linked) expectCode(() => resolveWorkspace(p, link), "POLICY_DENIED");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("volume policy flags, root check, sandboxPath validation, and read-only", () => {
  const root = tempDir("sb-mcp-vol-");
  const outside = tempDir("sb-mcp-vol-out-");
  const sub = path.join(root, "data");
  fs.mkdirSync(sub);
  try {
    const host = path.join(root, "file.txt");
    assert.equal(validateVolumes(policy(root), undefined), undefined);
    expectCode(() => validateVolumes(policy(root), [{ hostPath: sub, sandboxPath: "data" }]), "POLICY_DENIED");

    const allowed = policy(root, { allowVolume: true });
    assert.deepEqual(validateVolumes(allowed, [{ hostPath: sub, sandboxPath: "data", readOnly: true }]), [
      { hostPath: sub, sandboxPath: "data", readOnly: true },
    ]);
    assert.deepEqual(validateVolumes(allowed, [{ hostPath: sub, sandboxPath: "a/./b" }]), [
      { hostPath: sub, sandboxPath: "a/b" },
    ]);
    expectCode(() => validateVolumes(allowed, [{ hostPath: outside, sandboxPath: "data" }]), "POLICY_DENIED");
    expectCode(() => validateVolumes(allowed, [{ hostPath: host, sandboxPath: "data" }]), "INVALID_REQUEST");
    expectCode(() => validateVolumes(allowed, [{ hostPath: sub, sandboxPath: "/abs" }]), "INVALID_REQUEST");
    expectCode(() => validateVolumes(allowed, [{ hostPath: sub, sandboxPath: "../escape" }]), "INVALID_REQUEST");
    expectCode(() => validateVolumes(allowed, [{ hostPath: sub, sandboxPath: "." }]), "INVALID_REQUEST");

    const readOnly = policy(root, { allowVolume: true, readOnly: true });
    assert.deepEqual(validateVolumes(readOnly, [{ hostPath: sub, sandboxPath: "data", readOnly: true }]), [
      { hostPath: sub, sandboxPath: "data", readOnly: true },
    ]);
    expectCode(() => validateVolumes(readOnly, [{ hostPath: sub, sandboxPath: "data" }]), "POLICY_DENIED");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("network, env, and secret validation", () => {
  const p = policy("/tmp");
  expectCode(() => validateNetworkAllow(p, ["example.com:443"]), "POLICY_DENIED");
  assert.deepEqual(validateNetworkAllow(policy("/tmp", { allowNetwork: true }), ["example.com:443"]), ["example.com:443"]);
  assert.equal(validateNetworkAllow(p, undefined), undefined);
  expectCode(() => validateNetworkAllow(policy("/tmp", { allowNetwork: true }), [" "]), "INVALID_REQUEST");

  assert.deepEqual(validateEnv({ FOO: "bar" }), { FOO: "bar" });
  assert.equal(validateEnv({}), undefined);
  expectCode(() => validateEnv({ "BAD-NAME": "x" }), "INVALID_REQUEST");
  expectCode(() => validateEnv({ FOO: "x".repeat(32769) }), "INVALID_REQUEST");

  assert.deepEqual(validateSecrets(["TOKEN", "OTHER"]), ["TOKEN", "OTHER"]);
  expectCode(() => validateSecrets(["bad-name"]), "INVALID_REQUEST");
});
