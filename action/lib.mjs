import crypto from "node:crypto";

export const SUPPORTED_PLATFORMS = new Set(["linux", "darwin"]);
export const SUPPORTED_ARCHES = new Set(["x64", "arm64"]);

export function splitLines(value) {
  if (value == null) return [];
  return String(value)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function parseBoolean(value, name) {
  if (value == null || String(value).trim() === "") return false;
  const v = String(value).trim().toLowerCase();
  if (["true", "1", "yes"].includes(v)) return true;
  if (["false", "0", "no"].includes(v)) return false;
  throw new Error(`invalid boolean for ${name}: ${value}`);
}

export function validateVersion(value) {
  const v = String(value ?? "").trim();
  if (!/^(latest|\d+(\.\d+){0,2}|v\d+\.\d+\.\d+)$/.test(v)) {
    throw new Error(`invalid version: ${value}`);
  }
  return v === "" ? "latest" : v;
}

export function validateShards(value) {
  const n = Number(String(value).trim());
  if (!Number.isInteger(n) || n < 1 || n > 64) {
    throw new Error(`invalid shards: ${value}`);
  }
  return n;
}

export function validateTimeoutMs(value) {
  const n = Number(String(value).trim());
  if (!Number.isInteger(n) || n < 10 || n > 120000) {
    throw new Error(`invalid timeout-ms: ${value}`);
  }
  return n;
}

const VALID_RUNTIMES = new Set(["node", "python", "bash", "go", "rust", "java", "ruby", "php", "dotnet"]);
export function validateRuntime(value) {
  const v = String(value ?? "").trim();
  if (!VALID_RUNTIMES.has(v)) throw new Error(`invalid runtime: ${value}`);
  return v;
}

const VALID_REPORTS = new Set(["junit", "json", "text"]);
export function validateReport(value) {
  const v = String(value ?? "").trim();
  if (!VALID_REPORTS.has(v)) throw new Error(`invalid report: ${value}`);
  return v;
}

export function validateEnvName(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`invalid env var name: ${name}`);
  return name;
}

export function parseEnvPairs(lines) {
  return lines.map((line) => {
    const idx = line.indexOf("=");
    if (idx < 0) throw new Error(`invalid env entry (missing =): ${line}`);
    const key = line.slice(0, idx);
    validateEnvName(key);
    return { key, value: line.slice(idx + 1) };
  });
}

export function parseCommand(input) {
  const s = String(input ?? "");
  const out = [];
  let i = 0;
  let token = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;
  while (i < s.length) {
    const c = s[i];
    if (inSingle) {
      if (c === "'") {
        inSingle = false;
      } else {
        token += c;
        hasToken = true;
      }
      i++;
      continue;
    }
    if (inDouble) {
      if (c === '"') {
        inDouble = false;
      } else if (c === "\\") {
        const next = s[i + 1];
        if (next !== undefined) {
          token += next;
          hasToken = true;
          i++;
        } else {
          throw new Error("unterminated escape in command");
        }
      } else {
        token += c;
        hasToken = true;
      }
      i++;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      hasToken = true;
      i++;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      hasToken = true;
      i++;
      continue;
    }
    if (c === "\\") {
      const next = s[i + 1];
      if (next !== undefined) {
        token += next;
        hasToken = true;
        i += 2;
        continue;
      }
      throw new Error("unterminated escape in command");
    }
    if (/\s/.test(c)) {
      if (hasToken) {
        out.push(token);
        token = "";
        hasToken = false;
      }
      i++;
      continue;
    }
    token += c;
    hasToken = true;
    i++;
  }
  if (inSingle || inDouble) throw new Error("unterminated quote in command");
  if (hasToken) out.push(token);
  if (out.length === 0) throw new Error("command is empty");
  return out;
}

export function resolvePlatform(platform, arch) {
  const osName = platform === "linux" ? "linux" : platform === "darwin" ? "darwin" : null;
  const archName = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  if (!osName || !archName || !SUPPORTED_PLATFORMS.has(osName) || !SUPPORTED_ARCHES.has(arch)) {
    throw new Error(`unsupported platform: ${platform}/${arch}`);
  }
  return { os: osName, arch: archName, asset: `sandboxd-${osName}-${archName}` };
}

export function parseChecksums(text) {
  const map = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([0-9a-fA-F]{64})\s+(.+)$/);
    if (!m) continue;
    map.set(m[2].trim().replace(/^\*/, ""), m[1].toLowerCase());
  }
  return map;
}

export function verifyChecksum(assetName, buffer, checksums) {
  const expected = checksums.get(assetName);
  if (!expected) throw new Error(`missing checksum for ${assetName}`);
  const actual = crypto.createHash("sha256").update(buffer).digest("hex");
  if (actual !== expected) throw new Error(`checksum mismatch for ${assetName}`);
  return actual;
}

export function buildTestArgs(inputs) {
  const args = ["test", "-w", inputs.workspaceAbs, "-r", inputs.runtime, "--cwd", inputs.cwd, "--shards", String(inputs.shards), "--timeout-ms", String(inputs.timeoutMs)];
  for (const f of inputs.files) args.push("--files", f);
  if (inputs.memoryMiB) args.push("--memory-mib", String(inputs.memoryMiB));
  if (inputs.cpu) args.push("--cpu", String(inputs.cpu));
  if (inputs.networkAllow.length > 0) args.push("--allow-network");
  for (const n of inputs.networkAllow) args.push("--network-allow", n);
  for (const s of inputs.secrets) args.push("--secret", s);
  for (const e of inputs.envPairs) args.push("--env", `${e.key}=${e.value}`);
  args.push("--reporter", inputs.report);
  if (inputs.report !== "text") args.push("--output", inputs.reportAbs);
  args.push("--summary-json", inputs.summaryPath);
  args.push("--", ...inputs.commandArgv);
  return args;
}

export function renderSummaryMarkdown(summary, inputs) {
  const lines = [];
  const passed = summary?.exitCode === 0;
  lines.push(`## Sandbox tests: ${passed ? "passed" : "failed"}`);
  lines.push("");
  lines.push(`| Field | Value |`);
  lines.push(`|---|---|`);
  lines.push(`| Runtime | ${inputs.runtime} |`);
  lines.push(`| Workspace | ${inputs.workspaceAbs} |`);
  lines.push(`| Shards | ${inputs.shards} |`);
  lines.push(`| Targets | ${summary?.targets?.length ?? 0} |`);
  lines.push(`| Duration (ms) | ${summary?.durationMs ?? 0} |`);
  lines.push(`| Report | ${inputs.report} |`);
  lines.push("");
  if (Array.isArray(summary?.shardResults)) {
    lines.push("| Shard | Targets | Result | Exit | Duration (ms) |");
    lines.push("|---|---:|---|---:|---:|");
    for (const shard of summary.shardResults) {
      lines.push(`| ${shard.index + 1}/${shard.total} | ${shard.targets?.length ?? 0} | ${shard.result ?? ""} | ${shard.exitCode ?? ""} | ${shard.durationMs ?? ""} |`);
    }
    lines.push("");
  }
  if (Array.isArray(summary?.warnings) && summary.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of summary.warnings.slice(0, 20)) lines.push(`- ${String(w).replace(/\|/g, "\\|")}`);
    lines.push("");
  }
  return lines.join("\n");
}
