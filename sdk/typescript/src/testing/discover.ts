import fs from "node:fs";
import path from "node:path";
import { isNodeRuntime, isPythonRuntime } from "./env.js";
import { CommandBuildError, normalizeRuntimeName } from "./wrappers.js";

export class TestingError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TestingError";
  }
}

/** Byte-order comparison, independent of locale. */
export function compareByteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const NODE_PATTERNS = ["**/*.test.{js,mjs,cjs}", "**/*.spec.{js,mjs,cjs}"];
const PYTHON_PATTERNS = ["**/test_*.py", "**/*_test.py"];

const NODE_EXCLUDES = ["node_modules", ".git", "dist", "build", "coverage"];
const PYTHON_EXCLUDES = [".git", ".venv", "venv", "__pycache__", ".tox", "node_modules"];
const DEFAULT_EXCLUDES = [".git", "node_modules"];

export function presetForRuntime(runtime: string): { patterns: string[]; excludes: string[] } {
  if (isNodeRuntime(runtime)) return { patterns: [...NODE_PATTERNS], excludes: [...NODE_EXCLUDES] };
  if (isPythonRuntime(runtime)) return { patterns: [...PYTHON_PATTERNS], excludes: [...PYTHON_EXCLUDES] };
  return { patterns: [], excludes: [...DEFAULT_EXCLUDES] };
}

/** Escape regex special characters except those we handle as glob syntax. */
function escapeRegexChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * Convert a small glob subset to a RegExp.
 * Supported: * (no slash), ** (zero or more directories), ? (one non-slash char),
 * {a,b} alternatives without nesting. Other syntax is treated as literal text.
 */
export function globToRegExp(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // "**/": zero or more path segments
        if (pattern[i + 2] === "/") {
          out += "(?:[^/]+/)*";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close !== -1) {
        const body = pattern.slice(i + 1, close);
        if (body.length > 0 && !/[{}]/.test(body)) {
          const alternatives = body.split(",").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
          out += `(?:${alternatives.join("|")})`;
          i = close + 1;
          continue;
        }
      }
      out += "\\{";
      i += 1;
      continue;
    }
    out += escapeRegexChar(ch);
    i += 1;
  }
  out += "$";
  return new RegExp(out);
}

/** Validate and normalize a workspace-relative glob pattern. */
export function normalizePattern(pattern: string): string {
  if (typeof pattern !== "string" || pattern.trim().length === 0) {
    throw new TestingError("INVALID_REQUEST", "--files pattern must not be empty");
  }
  const raw = pattern.trim().replace(/\\/g, "/");
  if (raw.startsWith("/") || /^[A-Za-z]:\//.test(raw) || raw.startsWith("//")) {
    throw new TestingError("INVALID_REQUEST", `--files pattern must be relative to the workspace: ${pattern}`);
  }
  const segments = raw.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new TestingError("INVALID_REQUEST", `--files pattern must not contain '..': ${pattern}`);
  }
  const normalized = path.posix.normalize(raw).replace(/^\.\//, "");
  if (normalized === "." || normalized.length === 0) {
    throw new TestingError("INVALID_REQUEST", `--files pattern must name files: ${pattern}`);
  }
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new TestingError("INVALID_REQUEST", `--files pattern escapes the workspace: ${pattern}`);
  }
  return normalized;
}

export interface DiscoverOptions {
  workspace: string;
  runtime: string;
  files?: string[];
}

function walkWorkspace(root: string, excludes: Set<string>): string[] {
  const files: string[] = [];
  const stack: Array<{ dir: string; rel: string }> = [{ dir: root, rel: "" }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (excludes.has(entry.name)) continue;
        stack.push({ dir: path.join(current.dir, entry.name), rel });
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  }
  return files;
}

/** Find test target files in sorted byte order. */
export function discoverTargets(options: DiscoverOptions): string[] {
  const workspace = path.resolve(options.workspace);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(workspace);
  } catch {
    throw new TestingError("WORKSPACE_NOT_FOUND", `workspace not found: ${options.workspace}`);
  }
  if (!stat.isDirectory()) {
    throw new TestingError("INVALID_REQUEST", `workspace is not a directory: ${options.workspace}`);
  }

  const preset = presetForRuntime(options.runtime);
  const patterns = options.files && options.files.length > 0 ? options.files.map(normalizePattern) : preset.patterns;
  if (patterns.length === 0) {
    throw new TestingError(
      "INVALID_REQUEST",
      `runtime ${JSON.stringify(options.runtime)} has no target preset; pass --files GLOB or --no-targets`,
    );
  }
  // Fail fast on unknown runtimes even if a preset pattern list exists.
  try {
    normalizeRuntimeName(options.runtime);
  } catch (err) {
    throw new TestingError("INVALID_REQUEST", err instanceof CommandBuildError ? err.message : String(err));
  }

  const excludes = new Set(preset.excludes);
  const regexes = patterns.map(globToRegExp);
  const all = walkWorkspace(workspace, excludes);
  const matches = new Set<string>();
  for (const file of all) {
    if (regexes.some((re) => re.test(file))) matches.add(file);
  }
  const targets = [...matches].sort(compareByteOrder);
  if (targets.length === 0) {
    throw new TestingError("NO_TEST_TARGETS", `no test targets matched patterns: ${patterns.join(", ")}`);
  }
  return targets;
}
