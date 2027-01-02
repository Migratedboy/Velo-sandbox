import fs from "node:fs";
import path from "node:path";
import type { ShardResult, TestReport } from "./types.js";

export function renderJson(report: TestReport): string {
  return JSON.stringify(report, null, 2) + "\n";
}

function formatDuration(ms: number): string {
  return `${Math.round(ms)} ms`;
}

export function renderText(report: TestReport): string {
  const lines: string[] = [];
  const skipped = report.shardResults.filter((shard) => shard.skipped).length;
  const cancelled = report.shardResults.filter((shard) => shard.cancelled).length;
  const failed = report.shardResults.filter((shard) => !shard.ok && !shard.skipped && !shard.cancelled).length;
  const passed = report.shardResults.filter((shard) => shard.ok && !shard.skipped).length;
  const skippedNote = skipped > 0 ? ` (${skipped} skipped)` : "";
  lines.push(
    `[sb test] ${report.shards} ${report.shards === 1 ? "shard" : "shards"}: ${passed} passed, ${failed} failed` +
      (cancelled > 0 ? `, ${cancelled} cancelled` : "") +
      `${skippedNote} in ${formatDuration(report.durationMs)}`,
  );
  for (const shard of report.shardResults) {
    if (shard.ok || shard.skipped) continue;
    const reason = shard.cancelled
      ? "cancelled"
      : shard.timedOut
        ? "timed out"
        : shard.error
          ? `${shard.error.code}: ${shard.error.message}`
          : `exit ${shard.exitCode}`;
    lines.push(
      `[sb test] shard ${shard.index + 1}/${shard.total} failed (${reason})` +
        (shard.targets.length > 0 ? `: ${shard.targets.join(", ")}` : ""),
    );
  }
  return lines.join("\n") + "\n";
}

/** Remove characters that are not valid in XML 1.0. */
export function stripInvalidXmlChars(value: string): string {
  return value.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
}

export function escapeXml(value: string): string {
  return stripInvalidXmlChars(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const MAX_FAILURE_TEXT = 64 * 1024;

function failureText(shard: ShardResult): string {
  const raw = [shard.stderr, shard.stdout].filter((text) => text.length > 0).join("\n") || "(no output)";
  const clean = stripInvalidXmlChars(raw);
  const bytes = Buffer.from(clean, "utf8");
  if (bytes.length <= MAX_FAILURE_TEXT) return clean;
  let tail = bytes.subarray(bytes.length - MAX_FAILURE_TEXT).toString("utf8");
  // Drop a partial code point left at the cut boundary.
  if (tail.startsWith("\uFFFD")) tail = tail.slice(1);
  return tail + "\n...[truncated]";
}

export function renderJUnit(report: TestReport, now: Date = new Date()): string {
  const total = report.shardResults.length;
  const failures = report.shardResults.filter((shard) => !shard.ok && !shard.skipped).length;
  const skipped = report.shardResults.filter((shard) => shard.skipped).length;
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<testsuites name="sandbox-engine" tests="${total}" failures="${failures}" skipped="${skipped}" time="${(report.durationMs / 1000).toFixed(3)}">`,
  );
  const timestamp = now.toISOString();
  for (const shard of report.shardResults) {
    const failed = !shard.ok && !shard.skipped;
    const isSkipped = shard.skipped;
    const suiteName = `sb shard ${shard.index + 1}/${shard.total}`;
    lines.push(
      `  <testsuite name="${escapeXml(suiteName)}" tests="1" failures="${failed ? 1 : 0}" skipped="${isSkipped ? 1 : 0}" time="${(shard.durationMs / 1000).toFixed(3)}" timestamp="${timestamp}">`,
    );
    lines.push("    <properties>");
    lines.push(`      <property name="sb.runtime" value="${escapeXml(report.runtime)}"/>`);
    lines.push(`      <property name="sb.workspace" value="${escapeXml(report.workspace)}"/>`);
    lines.push(`      <property name="sb.targets" value="${escapeXml(shard.targets.join("\n"))}"/>`);
    lines.push("    </properties>");
    const caseName = `shard ${shard.index + 1}/${shard.total} (${shard.targets.length} targets)`;
    if (failed) {
      const message = shard.cancelled
        ? "cancelled"
        : shard.timedOut
          ? "timed out"
          : shard.error
            ? `${shard.error.code}: ${shard.error.message}`
            : `exit code ${shard.exitCode}`;
      const type = shard.cancelled ? "cancelled" : shard.timedOut ? "timeout" : shard.error ? "error" : "failure";
      lines.push(
        `    <testcase classname="sandbox-engine.shard" name="${escapeXml(caseName)}" time="${(shard.durationMs / 1000).toFixed(3)}">`,
      );
      lines.push(
        `      <failure message="${escapeXml(message)}" type="${escapeXml(type)}">${escapeXml(failureText(shard))}</failure>`,
      );
      lines.push("    </testcase>");
    } else if (isSkipped) {
      lines.push(
        `    <testcase classname="sandbox-engine.shard" name="${escapeXml(caseName)}" time="0.000">`,
      );
      lines.push('      <skipped message="no targets for shard"/>');
      lines.push("    </testcase>");
    } else {
      lines.push(
        `    <testcase classname="sandbox-engine.shard" name="${escapeXml(caseName)}" time="${(shard.durationMs / 1000).toFixed(3)}"/>`,
      );
    }
    lines.push("  </testsuite>");
  }
  lines.push("</testsuites>");
  return lines.join("\n") + "\n";
}

/** Write a file atomically using a temp file in the same directory. */
export function writeFileAtomic(filePath: string, content: string): void {
  const directory = path.dirname(filePath);
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error(`output directory does not exist: ${directory}`);
  }
  const temp = `${filePath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(temp, content, "utf8");
    fs.renameSync(temp, filePath);
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}
