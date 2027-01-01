import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { diffInputSchema, TOOL_DEFS } from "../schemas.js";
import { boundResult, stripDiffContent } from "../results.js";
import type { ToolContext, ToolExtra } from "../types.js";
import { mapSessionFailure, ownedEntry, toolError, toolSuccess } from "./common.js";

export async function diffTool(
  context: ToolContext,
  args: unknown,
  extra: ToolExtra,
): Promise<CallToolResult> {
  try {
    const input = diffInputSchema.parse(args);
    const entry = ownedEntry(context, input.sandboxId, context.sessions);
    const result = await context.sessions.enqueue(
      input.sandboxId,
      async () => {
        try {
          const diff = await entry.sandbox.diff();
          context.sessions.touch(input.sandboxId);
          return diff;
        } catch (err) {
          mapSessionFailure(context, context.sessions, input.sandboxId, err);
        }
      },
      extra.signal,
    );
    const include = input.includeDiffContent !== false;
    const files = include ? result.files : stripDiffContent(result.files);
    const bounded = boundResult({ sandboxId: result.sandboxId, files, resultTruncated: false }, context.policy.maxResultBytes);
    return toolSuccess(bounded as unknown as Record<string, unknown>);
  } catch (err) {
    return toolError(err, context, extra.requestId);
  }
}

export const diffDef = {
  name: "sandbox_diff" as const,
  config: {
    title: TOOL_DEFS.sandbox_diff.title,
    description: TOOL_DEFS.sandbox_diff.description,
    inputSchema: diffInputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  handler: diffTool,
};
