#!/usr/bin/env node
import { runMcpCli } from "./run.js";

async function main(): Promise<void> {
  const code = await runMcpCli(process.argv.slice(2));
  process.exitCode = code;
}

void main().catch((err) => {
  process.stderr.write(`sandbox-mcp: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
