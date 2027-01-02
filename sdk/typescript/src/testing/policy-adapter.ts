import fs from "node:fs";
import path from "node:path";
import { UsageError } from "../mcp/options.js";
import type { Policy } from "../mcp/types.js";

export interface CliPolicyOverrides {
  inputs?: string[];
  roots?: string[];
  readOnly?: boolean;
  allowNetwork?: boolean;
  allowVolume?: boolean;
}

/** Filesystem roots for the given host paths, so validation stays permissive but realpaths still resolve. */
export function filesystemRoots(inputs: string[]): string[] {
  const roots = new Set<string>();
  for (const input of inputs) {
    const value = input.trim();
    if (!value) continue;
    const root = path.parse(path.resolve(value)).root;
    roots.add(root || (process.platform === "win32" ? "C:\\" : "/"));
  }
  if (roots.size === 0) {
    roots.add(process.platform === "win32" ? "C:\\" : "/");
  }
  return [...roots].filter((root) => {
    try {
      return fs.statSync(root).isDirectory();
    } catch {
      return false;
    }
  });
}

function resolveRoots(rawRoots: string[]): string[] {
  const roots: string[] = [];
  for (const root of rawRoots) {
    let real: string;
    try {
      real = fs.realpathSync(root);
    } catch {
      throw new UsageError(`root does not exist: ${root}`);
    }
    if (!fs.statSync(real).isDirectory()) throw new UsageError(`root is not a directory: ${root}`);
    if (!roots.includes(real)) roots.push(real);
  }
  return roots;
}

/**
 * Build a policy for `sb test` that reuses MCP validation logic.
 *
 * Backward compatible: `buildCliPolicy(["/a", "/b"])` treats the array as host
 * inputs. New callers may pass an options object (or a second overrides arg).
 * When `--root` values are supplied they become the allowed roots (MCP parity);
 * otherwise roots are derived from the supplied host inputs to stay permissive.
 */
export function buildCliPolicy(
  inputOrOptions: string[] | CliPolicyOverrides = [],
  overrides?: CliPolicyOverrides,
): Policy {
  let options: CliPolicyOverrides;
  if (Array.isArray(inputOrOptions)) {
    options = { inputs: inputOrOptions, ...(overrides ?? {}) };
  } else {
    options = { ...(inputOrOptions ?? {}), ...(overrides ?? {}) };
  }

  const rawRoots = options.roots && options.roots.length > 0 ? options.roots : undefined;
  const inputs = options.inputs ?? [];
  let roots: string[];
  if (rawRoots) {
    roots = resolveRoots(rawRoots);
  } else if (inputs.length > 0) {
    roots = filesystemRoots(inputs);
  } else {
    try {
      roots = [fs.realpathSync(process.cwd())];
    } catch {
      roots = [process.platform === "win32" ? "C:\\" : "/"];
    }
  }
  const finalRoots = roots.length > 0 ? roots : [process.platform === "win32" ? "C:\\" : "/"];

  return {
    roots: finalRoots,
    readOnly: options.readOnly === true,
    allowNetwork: options.allowNetwork === true,
    allowVolume: options.allowVolume === true,
    autoStart: false,
    autoStartIdleTTL: 0,
    daemonBin: undefined,
    endpoint: "unix:///dev/null",
    token: process.env.SANDBOX_ENGINE_TOKEN,
    maxResultBytes: 1024 * 1024,
    progressIntervalMs: 100,
    platform: process.platform,
  };
}
