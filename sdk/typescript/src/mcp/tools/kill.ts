import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { killInputSchema, TOOL_DEFS } from "../schemas.js";
import { McpToolError } from "../policy.js";
import type { ToolContext, ToolExtra } from "../types.js";
import { ownedEntry, toolError, toolSuccess } from "./common.js";

export async function killTool(
  context: ToolContext,
  args: unknown,
  extra: ToolExtra,
): Promise<CallToolResult> {
  try {
    const input = killInputSchema.parse(args);
    const entry = ownedEntry(context, input.sandboxId, context.sessions);
    try {
      await context.sessions.enqueue(
        input.sandboxId,
        async () => {
          try {
            await entry.sandbox.kill();
          } catch (err) {
            if (!(err instanceof Error && "code" in err && (err as { code?: string }).code === "NOT_FOUND")) {
              throw err;
            }
          } finally {
            context.sessions.remove(input.sandboxId);
          }
        },
        extra.signal,
      );
    } catch (err) {
      // If the job failed after removal (or entry vanished), still report owned/inactive errors clearly.
      if (err instanceof McpToolError) throw err;
      throw err;
    }
    return toolSuccess({ sandboxId: input.sandboxId, killed: true });
  } catch (err) {
    return toolError(err, context, extra.requestId);
  }
}

export const killDef = {
  name: "sandbox_kill" as const,
  config: {
    title: TOOL_DEFS.sandbox_kill.title,
    description: TOOL_DEFS.sandbox_kill.description,
    inputSchema: killInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  handler: killTool,
};
