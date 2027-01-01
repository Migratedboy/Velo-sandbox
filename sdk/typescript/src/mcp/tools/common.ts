import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { SandboxError } from "../../errors.js";
import { redactText } from "../redact.js";
import { McpToolError, toMcpError } from "../policy.js";
import type { ToolContext } from "../types.js";
import type { SessionStore } from "../sessions.js";

/** Return a spec-compliant structured result plus a compact text summary (no duplicate full JSON). */
export function toolSuccess(value: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: summarize(value) }],
    structuredContent: value,
  };
}

function summarize(value: Record<string, unknown>): string {
  if (Array.isArray(value.sessions)) {
    return `sandbox-mcp: ${value.sessions.length} active session(s); full data is in structuredContent.`;
  }
  if (typeof value.stdout === "string" && typeof value.exitCode === "number") {
    const flags: string[] = [];
    if (value.timedOut) flags.push("timedOut");
    if (value.resultTruncated ?? value.truncated) flags.push("truncated");
    const suffix = flags.length ? ` (${flags.join(", ")})` : "";
    return `sandbox-mcp: sandbox ${String(value.sandboxId)} exited with code ${value.exitCode}${suffix}; full result is in structuredContent.`;
  }
  if (typeof value.ok === "boolean" && typeof value.endpoint === "string") {
    return `sandbox-mcp: daemon ${value.ok ? "reachable" : "unavailable"} at ${value.endpoint}; full result is in structuredContent.`;
  }
  if (typeof value.killed === "boolean") {
    return `sandbox-mcp: sandbox ${String(value.sandboxId)} ${value.killed ? "killed" : "not killed"}; full result is in structuredContent.`;
  }
  if (typeof value.sandboxId === "string") {
    return `sandbox-mcp: sandbox ${value.sandboxId}; full result is in structuredContent.`;
  }
  return "sandbox-mcp: call completed; full result is in structuredContent.";
}

export function toolError(err: unknown, context: ToolContext, requestId?: string | number): CallToolResult {
  const mapped: McpToolError = toMcpError(err, requestId);
  const payload: Record<string, unknown> = { code: mapped.code, message: mapped.message };
  if (mapped.requestId !== undefined) payload.requestId = mapped.requestId;
  const text = JSON.stringify(payload);
  const safeText = redactText(text, context.policy.token);
  return {
    isError: true,
    content: [{ type: "text", text: safeText }],
  };
}

export function ownedEntry(context: ToolContext, sandboxId: string, sessions: SessionStore) {
  const entry = sessions.entry(sandboxId);
  if (!entry) {
    throw new McpToolError(
      "SANDBOX_NOT_OWNED",
      `sandbox is not active or not owned: ${sandboxId}`,
    );
  }
  return entry;
}

export function mapSessionFailure(context: ToolContext, sessions: SessionStore, sandboxId: string, err: unknown): never {
  if (err instanceof SandboxError && err.code === "NOT_FOUND") {
    sessions.remove(sandboxId);
    throw new McpToolError("NOT_FOUND", `sandbox session expired or inactive: ${sandboxId}; start a new sandbox with sandbox_run`, err.requestId);
  }
  throw err;
}
