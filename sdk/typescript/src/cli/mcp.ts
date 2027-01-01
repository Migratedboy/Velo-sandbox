import { runMcpCli } from "../mcp/run.js";

/** `sb mcp` adapter: runs the same stdio MCP server as the sandbox-mcp bin. */
export async function mcpCommand(argv: string[]): Promise<number> {
  return await runMcpCli(argv);
}
