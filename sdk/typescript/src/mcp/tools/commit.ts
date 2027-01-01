import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { commitInputSchema, TOOL_DEFS } from "../schemas.js";
import { boundResult } from "../results.js";
import { McpToolError } from "../policy.js";
import type { ToolContext, ToolExtra } from "../types.js";
import { mapSessionFailure, ownedEntry, toolError, toolSuccess } from "./common.js";

export async function commitTool(
  context: ToolContext,
  args: unknown,
  extra: ToolExtra,
): Promise<CallToolResult> {
  try {
    const input = commitInputSchema.parse(args);
    if (context.policy.readOnly) {
      throw new McpToolError("POLICY_DENIED", "sandbox_commit is blocked because the server runs with --read-only");
    }
    const entry = ownedEntry(context, input.sandboxId, context.sessions);
    const result = await context.sessions.enqueue(
      input.sandboxId,
      async () => {
        try {
          const committed = await entry.sandbox.commit();
          context.sessions.remove(input.sandboxId);
          return committed;
        } catch (err) {
          // Keep the session on CONFLICT or transport errors; clear it only on NOT_FOUND.
          mapSessionFailure(context, context.sessions, input.sandboxId, err);
        }
      },
      extra.signal,
    );
    const bounded = boundResult(
      { sandboxId: result.sandboxId, files: result.files, resultTruncated: false },
      context.policy.maxResultBytes,
    );
    return toolSuccess(bounded as unknown as Record<string, unknown>);
  } catch (err) {
    return toolError(err, context, extra.requestId);
  }
}

export const commitDef = {
  name: "sandbox_commit" as const,
  config: {
    title: TOOL_DEFS.sandbox_commit.title,
    description: TOOL_DEFS.sandbox_commit.description,
    inputSchema: commitInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  handler: commitTool,
};
