#!/usr/bin/env node
// Convert a universal MCP config (mcp.universal.json) into per-agent config files.
// Usage:
//   node scripts/mcp-config.mjs --agent cursor
//   node scripts/mcp-config.mjs --all --out ./mcp-configs
//   node scripts/mcp-config.mjs --agent vscode --print

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";

const args = process.argv.slice(2);
let universalPath = "mcp.universal.json";
let agent = null;
let all = false;
let outDir = null;
let print = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--config") universalPath = args[++i];
  else if (a === "--agent") agent = args[++i];
  else if (a === "--all") all = true;
  else if (a === "--out") outDir = args[++i];
  else if (a === "--print") print = true;
  else if (a === "--help" || a === "-h") {
    console.log(`Usage: node scripts/mcp-config.mjs [--config FILE] [--agent NAME|--all] [--out DIR] [--print]\nAgents: claude-desktop, claude-code, cursor, vscode, windsurf, continue, cline, roo, zed, goose, jetbrains, opencode, amazonq, generic`);
    process.exit(0);
  }
}

const cfg = JSON.parse(readFileSync(resolve(universalPath), "utf8"));
const o = cfg.options;

function flags() {
  const f = ["-y", cfg.package, "mcp", "--root", o.root];
  if (o.autoStart) f.push("--auto-start");
  if (o.allowNetwork) f.push("--allow-network");
  if (o.allowVolume) f.push("--allow-volume");
  if (o.readOnly) f.push("--read-only");
  if (o.endpoint) f.push("--endpoint", o.endpoint);
  if (o.daemonBin) f.push("--daemon-bin", o.daemonBin);
  return f;
}

const baseArgs = ["npx", ...flags()];
const env = { ...cfg.env };
if (o.tokenEnv) env[o.tokenEnv] = env[o.tokenEnv] || "${input:token}";

const serversBlock = {
  [cfg.server]: {
    command: cfg.command,
    args: flags(),
    env,
  },
};

const agents = {
  "claude-desktop": () => ({ mcpServers: serversBlock }),
  "claude-code": () => ({ mcpServers: serversBlock }),
  "cursor": () => ({ mcpServers: serversBlock }),
  "vscode": () => ({ servers: { [cfg.server]: { type: "stdio", command: cfg.command, args: flags(), env } } }),
  "windsurf": () => ({ mcpServers: serversBlock }),
  "continue": () => ({ mcpServers: [{ name: cfg.server, command: cfg.command, args: flags(), env }] }),
  "cline": () => ({ mcpServers: { ...serversBlock, [cfg.server]: { ...serversBlock[cfg.server], disabled: false, autoApprove: [] } } }),
  "roo": () => ({ mcpServers: { ...serversBlock, [cfg.server]: { ...serversBlock[cfg.server], disabled: false } } }),
  "zed": () => ({ context_servers: { [cfg.server]: { command: { path: cfg.command, args: flags(), env }, settings: {} } } }),
  "goose": () => ({ extensions: { [cfg.server]: { name: cfg.server, type: "stdio", cmd: cfg.command, args: flags(), envs: env, enabled: true } } }),
  "jetbrains": () => ({ mcpServers: serversBlock }),
  "opencode": () => ({ mcp: { [cfg.server]: { type: "local", command: [cfg.command, ...flags()], environment: env } } }),
  "amazonq": () => ({ mcpServers: serversBlock }),
  "generic": () => ({ mcpServers: serversBlock }),
};

function filePath(a) {
  const map = {
    "claude-desktop": "claude_desktop_config.json",
    "claude-code": ".mcp.json",
    "cursor": ".cursor/mcp.json",
    "vscode": ".vscode/mcp.json",
    "windsurf": "mcp_config.json",
    "continue": "config.json",
    "cline": "cline_mcp_settings.json",
    "roo": "mcp_settings.json",
    "zed": "settings.json",
    "goose": "config.yaml",
    "jetbrains": "mcp.json",
    "opencode": "opencode.json",
    "amazonq": "mcp.json",
    "generic": "mcp.json",
  };
  return map[a];
}

function render(a) {
  if (a === "goose") {
    const y = agents[a]();
    // minimal yaml
    return `extensions:\n  ${cfg.server}:\n    name: ${cfg.server}\n    type: stdio\n    cmd: ${cfg.command}\n    args:\n${flags().map((f) => `      - ${f}`).join("\n")}\n    envs: {}\n    enabled: true\n`;
  }
  return JSON.stringify(agents[a](), null, 2) + "\n";
}

const targets = all ? Object.keys(agents) : (agent ? [agent] : []);
if (targets.length === 0) {
  console.error("Specify --agent NAME or --all. Use --help.");
  process.exit(1);
}

for (const a of targets) {
  if (!agents[a]) { console.error("Unknown agent: " + a); process.exit(1); }
  const content = render(a);
  if (print || !outDir) {
    console.log("===== " + a + " (" + filePath(a) + ") =====");
    console.log(content);
  }
  if (outDir) {
    const dir = resolve(outDir, a);
    const fullPath = resolve(dir, filePath(a));
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
    console.log("Wrote " + fullPath);
  }
}