import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { listInputSchema, TOOL_DEFS } from "../schemas.js";
import type { ToolContext, ToolExtra } from "../types.js";
import { toolError, toolSuccess } from "./common.js";

export async function listTool(
  context: ToolContext,
  args: unknown,
  extra: ToolExtra,
): Promise<CallToolResult> {
  try {
    listInputSchema.parse(args);
    const sessions = context.sessions.list();
    return toolSuccess({ sessions });
  } catch (err) {
    return toolError(err, context, extra.requestId);
  }
}

export const listDef = {
  name: "sandbox_list" as const,
  config: {
    title: TOOL_DEFS.sandbox_list.title,
    description: TOOL_DEFS.sandbox_list.description,
    inputSchema: listInputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  handler: listTool,
};
