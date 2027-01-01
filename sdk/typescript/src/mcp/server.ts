import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { VERSION } from "../version.js";
import {
  INSTRUCTIONS,
  commitOutputSchema,
  diffOutputSchema,
  killOutputSchema,
  listOutputSchema,
  pingOutputSchema,
  runOutputSchema,
} from "./schemas.js";
import { commitDef } from "./tools/commit.js";
import { diffDef } from "./tools/diff.js";
import { killDef } from "./tools/kill.js";
import { listDef } from "./tools/list.js";
import { pingDef } from "./tools/ping.js";
import { runDef } from "./tools/run.js";
import type { ToolContext, ToolExtra } from "./types.js";

export function createMcpServer(context: ToolContext, version: string = VERSION): McpServer {
  const server = new McpServer(
    { name: "sandbox-engine", version },
    {
      instructions: INSTRUCTIONS,
    },
  );

  server.registerTool(
    runDef.name,
    { ...runDef.config, outputSchema: runOutputSchema },
    async (args, extra) => runDef.handler(context, args, extra as unknown as ToolExtra),
  );
  server.registerTool(
    diffDef.name,
    { ...diffDef.config, outputSchema: diffOutputSchema },
    async (args, extra) => diffDef.handler(context, args, extra as unknown as ToolExtra),
  );
  server.registerTool(
    commitDef.name,
    { ...commitDef.config, outputSchema: commitOutputSchema },
    async (args, extra) => commitDef.handler(context, args, extra as unknown as ToolExtra),
  );
  server.registerTool(
    killDef.name,
    { ...killDef.config, outputSchema: killOutputSchema },
    async (args, extra) => killDef.handler(context, args, extra as unknown as ToolExtra),
  );
  server.registerTool(
    listDef.name,
    { ...listDef.config, outputSchema: listOutputSchema },
    async (args, extra) => listDef.handler(context, args, extra as unknown as ToolExtra),
  );
  server.registerTool(
    pingDef.name,
    { ...pingDef.config, outputSchema: pingOutputSchema },
    async (args, extra) => pingDef.handler(context, args, extra as unknown as ToolExtra),
  );
  return server;
}
