# MCP client setup for every AI coding agent

This guide shows how to connect the `sandbox-engine` MCP server to popular AI coding agents. The server is a stdio process. Every agent below uses the same three pieces:

## Universal config + converter

Edit one file, `mcp.universal.json` at the project root, then generate per-agent configs:

```bash
# Print one agent's config
node scripts/mcp-config.mjs --agent cursor --print

# Generate all agents into a folder
node scripts/mcp-config.mjs --all --out ./mcp-configs
```

Supported `--agent` values: `claude-desktop`, `claude-code`, `cursor`, `vscode`, `windsurf`, `continue`, `cline`, `roo`, `zed`, `goose`, `jetbrains`, `opencode`, `amazonq`, `generic`.

The universal file holds the server name, package, command, and options (root, autoStart, allowNetwork, allowVolume, readOnly, endpoint, daemonBin, tokenEnv). The converter maps those options to each agent's flag and key format.

- **Command:** `npx -y sandbox-engine@latest mcp` (or a local `node sdk/typescript/dist/mcp/main.js`).
- **Root flag:** `--root /path/to/your/project` (repeatable).
- **Daemon:** a running `sandboxd`, or `--auto-start` with a local daemon binary.

Replace `/path/to/your/project` with your real project folder. Keep secrets in environment variables, not in shared config files.

For tool inputs, flags, cancellation, and troubleshooting, see [docs/mcp.md](mcp.md).

---

## Claude Desktop

Config file location:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@latest", "mcp", "--root", "/path/to/your/project", "--auto-start"],
      "env": {}
    }
  }
}
```

Restart Claude Desktop after saving. The sandbox tools appear under the tools icon.

---

## Claude Code (CLI)

Project-level (shared with your team): create `.mcp.json` in the repo root:

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@latest", "mcp", "--root", ".", "--auto-start", "--allow-network", "--allow-volume"],
      "env": {}
    }
  }
}
```

Or add it globally with the CLI:

```bash
claude mcp add sandbox -- npx -y sandbox-engine@latest mcp --root /path/to/your/project --auto-start
```

Check it with `claude mcp list`. Remove with `claude mcp remove sandbox`.

---

## Cursor

Project-level: `.cursor/mcp.json`. Global: `~/.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@latest", "mcp", "--root", "/path/to/your/project", "--auto-start"],
      "env": {}
    }
  }
}
```

Open Cursor Settings → MCP to confirm the server shows as connected.

---

## VS Code (GitHub Copilot / MCP extension)

Project-level: `.vscode/mcp.json`.

```json
{
  "servers": {
    "sandbox": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "sandbox-engine@latest", "mcp", "--root", "/path/to/your/project"],
      "env": {}
    }
  }
}
```

Open the Command Palette → "MCP: List Servers" to verify. VS Code uses the `servers` key (not `mcpServers`).

---

## Windsurf (Codeium)

Config file: `~/.codeium/windsurf/mcp_config.json`.

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@latest", "mcp", "--root", "/path/to/your/project", "--auto-start"],
      "env": {}
    }
  }
}
```

Restart Windsurf. Check the MCP panel in settings.

---

## Continue.dev

Config file: `~/.continue/config.json`. Add a `mcpServers` array entry.

```json
{
  "mcpServers": [
    {
      "name": "sandbox",
      "command": "npx",
      "args": ["-y", "sandbox-engine@latest", "mcp", "--root", "/path/to/your/project", "--auto-start"],
      "env": {}
    }
  ]
}
```

Reload the Continue extension.

---

## Cline (VS Code extension)

Cline stores MCP settings in `cline_mcp_settings.json`. Open it from the Cline sidebar → MCP Servers → "Configure MCP Servers".

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@latest", "mcp", "--root", "/path/to/your/project", "--auto-start"],
      "env": {},
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

---

## Roo Code

Same format as Cline. Open Roo Code settings → MCP → "Edit MCP Settings".

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@latest", "mcp", "--root", "/path/to/your/project", "--auto-start"],
      "env": {},
      "disabled": false
    }
  }
}
```

---

## Zed

Config file: `~/.config/zed/settings.json`. Use the `context_servers` key.

```json
{
  "context_servers": {
    "sandbox": {
      "command": {
        "path": "npx",
        "args": ["-y", "sandbox-engine@latest", "mcp", "--root", "/path/to/your/project", "--auto-start"],
        "env": {}
      },
      "settings": {}
    }
  }
}
```

---

## Goose (Block)

Config file: `~/.config/goose/config.yaml`.

```yaml
extensions:
  sandbox:
    name: sandbox
    type: stdio
    cmd: npx
    args:
      - -y
      - sandbox-engine@latest
      - mcp
      - --root
      - /path/to/your/project
      - --auto-start
    envs: {}
    enabled: true
```

---

## JetBrains IDEs (IntelliJ, WebStorm, PyCharm, …)

Install the "MCP Server" plugin or use the built-in AI Assistant MCP support. Then add a server in Settings → Tools → MCP Servers:

- Name: `sandbox`
- Command: `npx`
- Arguments: `-y sandbox-engine@latest mcp --root /path/to/your/project --auto-start`
- Environment: (empty or your token)

---

## Aider

Aider does not speak MCP natively. Use an MCP-to-OpenAI bridge, or run the sandbox tools through the `sb` CLI inside Aider's shell commands:

```bash
sb run --workspace /path/to/your/project --runtime node "console.log('hi')"
```

For full MCP support, prefer one of the agents above.

---

## OpenCode

Config file: `opencode.json` in the project root or `~/.config/opencode/opencode.json`.

```json
{
  "mcp": {
    "sandbox": {
      "type": "local",
      "command": ["npx", "-y", "sandbox-engine@latest", "mcp", "--root", ".", "--auto-start"],
      "environment": {}
    }
  }
}
```

---

## Amazon Q Developer (CLI)

Add the server in `~/.aws/amazonq/mcp.json`:

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "npx",
      "args": ["-y", "sandbox-engine@latest", "mcp", "--root", "/path/to/your/project", "--auto-start"],
      "env": {}
    }
  }
}
```

---

## Generic stdio MCP client

Any client that supports stdio MCP can launch the server directly:

```bash
npx -y sandbox-engine@latest mcp --root /path/to/your/project --auto-start
```

Or with a local build:

```bash
node /path/to/sandbox-engine/sdk/typescript/dist/mcp/main.js --root /path/to/your/project --auto-start
```

The server speaks JSON-RPC over stdin/stdout. Logs go to stderr.

---

## Windows + WSL2 (all agents)

On Windows, run the daemon over loopback TCP. Use the same config shape for any agent, with these args:

```json
{
  "command": "npx",
  "args": [
    "-y", "sandbox-engine@latest", "mcp",
    "--root", "D:\\\\proj\\\\app",
    "--endpoint", "tcp://127.0.0.1:7522",
    "--auto-start",
    "--daemon-bin", "D:\\\\path\\\\to\\\\sandboxd-windows-amd64.exe"
  ],
  "env": {
    "SANDBOX_ENGINE_TOKEN": "your-token"
  }
}
```

The Windows launcher needs its sibling `sandboxd-linux-amd64` binary. The root must be a Windows host path; the SDK maps it to `/mnt/...` for the WSL2 daemon.

---

## Minimal flags cheat sheet

| Flag | Purpose |
|---|---|
| `--root DIR` | Allowed workspace root (repeatable). |
| `--read-only` | Blocks `sandbox_commit` and writable volumes. |
| `--allow-network` | Enables `networkAllow` in runs. |
| `--allow-volume` | Enables `volumes` in runs. |
| `--auto-start` | Starts a local daemon if unreachable. |
| `--endpoint URL` | `unix:///path` or `tcp://127.0.0.1:port`. |
| `--token TOKEN` | Auth token (prefer `SANDBOX_ENGINE_TOKEN` env). |

---

## Verify the connection

Ask the agent: "Call sandbox_ping." A working setup returns daemon version, platform, and available runtimes. If it fails, check:

- Node.js 20+ is on PATH.
- The daemon is reachable (or `--auto-start` is set with a valid `--daemon-bin`).
- `--root` points to an existing directory.
- No non-JSON text is printed on stdout (logs must go to stderr).

---

## Tips for agents

- Use `sandbox_run` with `code` for snippets, or `command` for argv (no host shell).
- Reuse the returned `sandboxId` to keep working in the same sandbox.
- Call `sandbox_diff` to inspect changes before committing.
- Call `sandbox_commit` to apply changes to the host, or `sandbox_kill` to discard.
- Use `--read-only` for safe exploration.