import fs from "node:fs";
import path from "node:path";
import { SandboxError } from "../errors.js";
import type { Policy } from "./types.js";

export class McpToolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = "McpToolError";
  }
}

export function cancelledError(): McpToolError {
  return new McpToolError("CANCELLED", "request cancelled");
}

export function toMcpError(err: unknown, requestId?: string | number): McpToolError {
  if (err instanceof McpToolError) {
    if (err.requestId === undefined && requestId !== undefined) {
      return new McpToolError(err.code, err.message, String(requestId));
    }
    return err;
  }
  if (err instanceof SandboxError) {
    return new McpToolError(err.code, err.message, err.requestId ?? (requestId !== undefined ? String(requestId) : undefined));
  }
  if (err instanceof Error && (err.name === "ZodError" || "issues" in err)) {
    return new McpToolError(
      "INVALID_REQUEST",
      err.message.replace(/\s+/g, " ").trim(),
      requestId !== undefined ? String(requestId) : undefined,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return new McpToolError("INTERNAL", message, requestId !== undefined ? String(requestId) : undefined);
}

/** True when target is the root or inside it, using platform path rules. */
export function isWithinRoot(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const pm = platform === "win32" ? path.win32 : path.posix;
  let r = root;
  let t = target;
  if (platform === "win32") {
    r = r.toLowerCase();
    t = t.toLowerCase();
  }
  const rel = pm.relative(r, t);
  if (rel === "") return true;
  if (pm.isAbsolute(rel)) return false;
  if (rel === ".." || rel.startsWith(".." + pm.sep)) return false;
  return true;
}

function resolveExistingDir(policy: Policy, input: string, label: "workspace" | "volume"): string {
  const platform = policy.platform ?? process.platform;
  const pm = platform === "win32" ? path.win32 : path.posix;
  const value = input.trim();
  if (!value) {
    throw new McpToolError(label === "workspace" ? "INVALID_REQUEST" : "INVALID_REQUEST", `${label} path is required`);
  }
  const absolute = pm.isAbsolute(value) ? value : pm.resolve(value);
  let real: string;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    throw new McpToolError(
      label === "workspace" ? "WORKSPACE_NOT_FOUND" : "INVALID_REQUEST",
      `${label} path not found: ${input}`,
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new McpToolError("INVALID_REQUEST", `${label} path is not accessible: ${input}`);
  }
  if (!stat.isDirectory()) {
    throw new McpToolError("INVALID_REQUEST", `${label} path is not a directory: ${input}`);
  }
  const allowed = policy.roots.some((root) => isWithinRoot(root, real, platform));
  if (!allowed) {
    throw new McpToolError(
      "POLICY_DENIED",
      `${label} path is outside the allowed roots (${policy.roots.join(", ")}): ${real}`,
    );
  }
  return real;
}

export function resolveWorkspace(policy: Policy, input?: string): string {
  return resolveExistingDir(policy, input ?? policy.roots[0], "workspace");
}

function validateSandboxPath(value: string): string {
  if (!value.trim()) throw new McpToolError("INVALID_REQUEST", "volume sandboxPath is required");
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value)) {
    throw new McpToolError("INVALID_REQUEST", "volume sandboxPath must be relative");
  }
  const clean = path.posix.normalize(value.replace(/\\/g, "/"));
  if (clean === ".." || clean.startsWith("../")) {
    throw new McpToolError("INVALID_REQUEST", "volume sandboxPath must not escape the workspace");
  }
  return clean === "." ? "" : clean;
}

export interface ValidatedVolume {
  hostPath: string;
  sandboxPath: string;
  readOnly?: boolean;
}

export function validateVolumes(
  policy: Policy,
  volumes: Array<{ hostPath: string; sandboxPath: string; readOnly?: boolean }> | undefined,
): ValidatedVolume[] | undefined {
  if (!volumes || volumes.length === 0) return undefined;
  if (!policy.allowVolume) {
    throw new McpToolError("POLICY_DENIED", "volumes are disabled; start the server with --allow-volume");
  }
  return volumes.map((volume) => {
    if (typeof volume.hostPath !== "string" || typeof volume.sandboxPath !== "string") {
      throw new McpToolError("INVALID_REQUEST", "volume hostPath and sandboxPath must be strings");
    }
    const sandboxPath = validateSandboxPath(volume.sandboxPath);
    if (!sandboxPath) throw new McpToolError("INVALID_REQUEST", "volume sandboxPath must not be the workspace root");
    const hostPath = resolveExistingDir(policy, volume.hostPath, "volume");
    const readOnly = Boolean(volume.readOnly);
    if (policy.readOnly && !readOnly) {
      throw new McpToolError("POLICY_DENIED", "writable volumes are disabled in read-only mode");
    }
    return readOnly ? { hostPath, sandboxPath, readOnly: true } : { hostPath, sandboxPath };
  });
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return undefined;
  const keys = Object.keys(env);
  if (keys.length === 0) return undefined;
  if (keys.length > 64) throw new McpToolError("INVALID_REQUEST", "env may contain at most 64 variables");
  for (const key of keys) {
    if (!ENV_NAME.test(key)) throw new McpToolError("INVALID_REQUEST", `invalid env variable name ${JSON.stringify(key)}`);
    if (typeof env[key] !== "string") throw new McpToolError("INVALID_REQUEST", `env value for ${key} must be a string`);
    if (Buffer.byteLength(env[key], "utf8") > 32768) {
      throw new McpToolError("INVALID_REQUEST", `env value for ${key} exceeds 32768 bytes`);
    }
  }
  return { ...env };
}

export function validateSecrets(secrets: string[] | undefined): string[] | undefined {
  if (!secrets || secrets.length === 0) return undefined;
  if (secrets.length > 32) throw new McpToolError("INVALID_REQUEST", "secrets may contain at most 32 names");
  for (const name of secrets) {
    if (!ENV_NAME.test(name)) throw new McpToolError("INVALID_REQUEST", `invalid secret name ${JSON.stringify(name)}`);
  }
  return [...secrets];
}

export function validateNetworkAllow(policy: Policy, entries: string[] | undefined): string[] | undefined {
  if (!entries || entries.length === 0) return undefined;
  if (!policy.allowNetwork) {
    throw new McpToolError("POLICY_DENIED", "network access is disabled; start the server with --allow-network");
  }
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.trim() || entry.length > 255) {
      throw new McpToolError("INVALID_REQUEST", "invalid networkAllow entry");
    }
  }
  return [...entries];
}
