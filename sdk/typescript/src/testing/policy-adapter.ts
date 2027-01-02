import fs from "node:fs";
import path from "node:path";
import type { Policy } from "../mcp/types.js";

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

/**
 * Build a permissive policy for `sb test` that reuses MCP validation logic
 * (realpath resolution, root containment, volume sandbox paths) without
 * imposing MCP's feature flags or allowed-root restrictions.
 */
export function buildCliPolicy(inputs: string[]): Policy {
  const roots = filesystemRoots(inputs);
  const validRoots =
    roots.length > 0 ? roots : [process.platform === "win32" ? "C:\\" : "/"];
  return {
    roots: validRoots,
    readOnly: false,
    allowNetwork: true,
    allowVolume: true,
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
