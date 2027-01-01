import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { pingInputSchema, TOOL_DEFS } from "../schemas.js";
import { VERSION } from "../../version.js";
import type { ToolContext, ToolExtra } from "../types.js";
import { toolError, toolSuccess } from "./common.js";

export async function pingTool(
  context: ToolContext,
  args: unknown,
  extra: ToolExtra,
): Promise<CallToolResult> {
  try {
    pingInputSchema.parse(args);
    const status = await context.daemon.ping();
    const ping = status.ping;
    return toolSuccess({
      ok: true,
      endpoint: context.policy.endpoint,
      version: typeof ping.version === "string" ? ping.version : undefined,
      cliVersion: VERSION,
      platform: typeof ping.platform === "string" ? ping.platform : undefined,
      protocol: typeof ping.protocol === "string" ? ping.protocol : undefined,
      capabilities: Array.isArray(ping.capabilities) ? ping.capabilities : [],
      runtimes: Array.isArray(ping.runtimes) ? ping.runtimes : null,
      daemonStartedByServer: status.startedByServer,
      sandboxCount: context.sessions.count(),
    });
  } catch (err) {
    return toolError(err, context, extra.requestId);
  }
}

export const pingDef = {
  name: "sandbox_ping" as const,
  config: {
    title: TOOL_DEFS.sandbox_ping.title,
    description: TOOL_DEFS.sandbox_ping.description,
    inputSchema: pingInputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  handler: pingTool,
};
