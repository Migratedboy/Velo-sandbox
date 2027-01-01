import type { FileDiff } from "../types.js";

const TRUNCATION_MARKER = "\n...[truncated by sandbox-mcp]";

export function stripDiffContent(files: FileDiff[]): FileDiff[] {
  return files.map((file) => {
    if (file.kind === "symlink" || file.kind === "directory") return { ...file };
    const copy: FileDiff = { ...file, contentOmitted: true };
    delete copy.content;
    delete copy.contentBase64;
    return copy;
  });
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function truncateTextToBytes(value: string, limit: number): string {
  if (limit <= 0) return "";
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(value.slice(0, mid), "utf8") <= limit) lo = mid;
    else hi = mid - 1;
  }
  // Do not leave half of a surrogate pair.
  if (lo > 0) {
    const code = value.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return value.slice(0, lo);
}

interface BoundedShape {
  stdout?: unknown;
  stderr?: unknown;
  warnings?: unknown;
  fileDiffs?: unknown;
  files?: unknown;
  resultTruncated?: unknown;
}

/**
 * Bound a tool result to maxBytes of JSON. Order: strip file contents, trim
 * stdout/stderr, then drop trailing warnings/diff entries. Sets resultTruncated.
 */
export function boundResult<T extends object>(value: T, maxBytes: number): T {
  let out = JSON.parse(JSON.stringify(value)) as T & BoundedShape;
  if (byteLength(out) <= maxBytes) {
    if ("resultTruncated" in value) out.resultTruncated = false;
    return out;
  }
  let truncated = false;
  const lists: FileDiff[][] = [];
  if (Array.isArray(out.fileDiffs)) lists.push(out.fileDiffs as FileDiff[]);
  if (Array.isArray(out.files)) lists.push(out.files as FileDiff[]);
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) {
      const file = list[i];
      if (file.kind === "symlink" || file.kind === "directory") continue;
      if (file.content !== undefined || file.contentBase64 !== undefined) {
        delete file.content;
        delete file.contentBase64;
        file.contentOmitted = true;
        truncated = true;
      }
    }
  }
  if (truncated && byteLength(out) <= maxBytes) {
    out.resultTruncated = true;
    return out;
  }

  let guard = 0;
  while (byteLength(out) > maxBytes && guard++ < 200) {
    const excess = byteLength(out) - maxBytes;
    const fields: Array<"stdout" | "stderr"> = ["stdout", "stderr"];
    let changed = false;
    for (const field of fields) {
      const current = out[field];
      if (typeof current !== "string" || current.length === 0) continue;
      const currentBytes = Buffer.byteLength(current, "utf8");
      const keep = Math.max(0, currentBytes - excess - Buffer.byteLength(TRUNCATION_MARKER, "utf8") - 16);
      out[field] = truncateTextToBytes(current, keep) + TRUNCATION_MARKER;
      truncated = true;
      out.resultTruncated = true;
      changed = true;
      if (byteLength(out) <= maxBytes) break;
    }
    if (changed && byteLength(out) <= maxBytes) break;
    if (!changed) {
      if (Array.isArray(out.warnings) && out.warnings.length > 0) {
        (out.warnings as unknown[]).pop();
        truncated = true;
        out.resultTruncated = true;
        continue;
      }
      const diffList = Array.isArray(out.fileDiffs) ? (out.fileDiffs as unknown[]) : Array.isArray(out.files) ? (out.files as unknown[]) : undefined;
      if (diffList && diffList.length > 0) {
        diffList.pop();
        truncated = true;
        out.resultTruncated = true;
        continue;
      }
      break;
    }
  }
  if (truncated) out.resultTruncated = true;

  if (byteLength(out) > maxBytes) {
    const minimal = {
      error: "result exceeds max-result-bytes",
      resultTruncated: true,
    };
    return minimal as unknown as T;
  }
  return out;
}
