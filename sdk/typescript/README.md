<p align="center">
  <img src="../../assets/logo.png" alt="nimpbox logo" width="120">
</p>

# nimpbox (TypeScript SDK)

Promise-based Node.js client, `sb` CLI, and `sandbox-mcp` stdio MCP server for the local `sandboxd` ephemeral sandbox engine. Works on Linux and macOS with a Unix socket, and on Windows against a WSL2 daemon over loopback TCP.

## Install / build

```bash
npm install
npm run build
```

## Usage

```ts
import { Sandbox } from "nimpbox";

const sb = new Sandbox({ workspace: process.cwd(), runtime: "node" });
const result = await sb.run("const fs = require('node:fs'); fs.writeFileSync('out.txt', 'ok\\n'); console.log('done');");
console.log(result.exitCode, result.stdout, result.fileDiffs);
await sb.commit(); // copies winning changes to the host; or await sb.kill() to discard
```

`fileDiffs` lists cumulative pending changes in the sandbox at that point. `sb.diff()` fetches them without running code. `sb.kill()` is idempotent. `sb.commit()` and `sb.kill()` clear `sb.id`.

`sb.runStream(code, options?)` runs code with streaming output: pass `{ onStdout, onStderr }` to receive chunks as they arrive. The returned `RunResult` also contains the full accumulated `stdout` and `stderr`. Volumes, secrets, and networkAllow are accepted in the per-run options.

Each `FileDiff` has `path`, `change` (`"added" | "modified" | "deleted"`), `kind` (`"file" | "symlink" | "directory"`), optional octal `mode` (for example `"0755"`), `size`, symlink `target`, UTF-8 `content`, binary `contentBase64`, or `contentOmitted: true` when over the 256 KiB file / 4 MiB total limit. Commit applies files, symlinks with relative in-workspace targets, modes, and empty directories; FIFOs, sockets, and device nodes are ignored.

## Options

```ts
new Sandbox({
  workspace: "D:\\proj\\app",        // maps to /mnt/d/proj/app for a WSL2 daemon
  runtime: "node",                   // "node" | "python" | "bash" | "ruby" | "php" | "go" | "rust" | "java" | aliases (Java source must define Main or no public class)
  cwd: ".",                          // relative to workspace
  timeoutMs: 5000,                   // daemon default 5000
  maxMemoryMiB: 512,                 // daemon default 512
  maxCpuCores: 1.0,                  // daemon default 1.0 core (+ burst on cgroup v2)
  endpoint: "tcp://127.0.0.1:7522",  // default on win32; unix:///tmp/sandbox-engine.sock elsewhere
  token: process.env.SANDBOX_ENGINE_TOKEN,
  pathStyle: "auto",                 // "auto" | "posix" | "windows"
  env: { FOO: "bar" },               // merged on top of the clean base env
});

// Per-run options also accept volumes, secrets, and networkAllow:
// sb.run(code, {
//   volumes: [{ hostPath: "/host/dir", sandboxPath: "vol", readOnly: false }],
//   secrets: ["API_KEY"],              // becomes SANDBOX_SECRET_API_KEY, redacted to ***
//   networkAllow: ["example.com:443"], // empty means deny all
// On Linux this is enforced by a host filtering CONNECT proxy exposed through
// HTTP_PROXY/HTTPS_PROXY (socket bind-mounted at /tmp/sandbox-proxy.sock);
// only proxy-aware clients are filtered, and raw sockets bypass it.
// });
```

Environment: `SANDBOX_ENGINE_ENDPOINT`, `SANDBOX_ENGINE_SOCKET` (Unix path), `SANDBOX_ENGINE_TOKEN`.

The daemon also supports `--audit-log FILE` to append one JSON audit line per request.

## Errors

Failures reject with `SandboxError { code, message, requestId? }`. Common codes: `INVALID_REQUEST`, `BAD_REQUEST`, `NOT_FOUND`, `UNSUPPORTED`, `SANDBOX_SETUP`, `UNAUTHORIZED`, `TIMEOUT`, `CONNECTION_ERROR`, `IO_ERROR`, `INTERNAL`, `CONFLICT`.

## CLI (`sb`) and MCP server

`npm install -g nimpbox` (or `npm link` in this folder) installs `sb` and `sandbox-mcp`. After `npm run build`, run them directly with `node dist/cli.js` and `node dist/mcp/main.js`.

```bash
sb run --workspace . --runtime node "console.log('hello')"
sb run --workspace . --runtime bash --commit "printf 'x\n' > out.txt"
echo "print(6 * 7)" | sb run --workspace . --runtime python
sb run --workspace ./proj --runtime node --json "console.log('hi')"
sb ping --endpoint tcp://127.0.0.1:7522 --token "$SANDBOX_ENGINE_TOKEN"
sb test --workspace . --shards 4 -- node --test
```

`sb run` reads code from `-c/--code`, `--file PATH`, positional arguments, or stdin. It writes runtime stdout and stderr through. Changes are discarded by default; `--commit` applies them. `--json` prints `{ "run": ..., "commit": ... }` with `commit: null` on discard. The process exits with the runtime exit code, or 2 for a client or daemon error. Options: `--workspace/-w`, `--runtime/-r`, `--cwd`, `--timeout-ms`, `--memory-mib`, `--cpu`, `--endpoint`, `--token`, `--socket`, `--quiet/-q`. Run `sb help` for the full list.

### `sb test`

`sb test` runs test files in parallel sandboxes. It discovers Node and Python tests (or uses repeatable `--files GLOB`), splits targets across `--shards N`, sets `SB_SHARD_INDEX`, `SB_SHARD_TOTAL`, and `SB_TEST_TARGETS`, and writes text, JSON, or JUnit reports. Tests never commit host changes.

```bash
sb test --workspace . -- node --test
sb test --workspace . --shards 4 --reporter json --output sb-report.json -- node --test
sb test --workspace . --files "tests/test_*.py" -- pytest {targets}
```

Key options: `--shards`, `--max-parallel`, `--fail-fast`, `--retry`, `--only-failed FILE`, `--timeout-ms`, `--reporter text|json|junit`, `--output FILE`, `--summary-json FILE`, `--dry-run`, `--plan-json FILE`, `--root DIR`, `--read-only`, `--allow-volume`, `--allow-network`. Run `sb test --help` for all options. Full reference: [docs/testing.md](../../docs/testing.md).

From Git Bash on Windows, prefix `MSYS_NO_PATHCONV=1` when you pass a WSL-style path (for example `/tmp/sb-ws`), or pass a Windows drive path like `D:\proj\app`.

### MCP server

`sandbox-mcp` (or `sb mcp`) starts a stdio MCP server with six tools: `sandbox_run`, `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, `sandbox_list`, and `sandbox_ping`.

```bash
# dedicated bin
sandbox-mcp --root /abs/projects --endpoint unix:///tmp/sandbox-engine.sock

# same server through sb, with a bounded auto-started daemon
sb mcp --root /abs/projects --read-only --auto-start --auto-start-idle-ttl 600
```

Use `--root` (repeatable), `--read-only`, `--allow-network`, `--allow-volume`, `--auto-start`, `--daemon-bin`, `--endpoint`/`--socket`, `--token` (prefer `SANDBOX_ENGINE_TOKEN`), `--max-result-bytes` (default 1048576), and `--progress-interval-ms` (default 100). Run `sandbox-mcp --help` for all options. Client configs (Claude Desktop, Cursor, VS Code, Windows/WSL2), cancellation semantics, and troubleshooting are in [docs/mcp.md](../../docs/mcp.md).

## Windows + WSL2

From Windows, start the daemon with the sibling Linux binary:

```powershell
.\build\sandboxd-windows-amd64.exe serve --listen tcp://127.0.0.1:7522 --token $env:SANDBOX_ENGINE_TOKEN
```

This launches the Linux daemon in WSL2. It also finds a real Linux `node` binary for the Node runtime. If WSL has none, the launcher installs Node.js 22.15.0 once at `~/.local/share/sandbox-engine/node`; use `--wsl-node PATH` to pick a specific binary. You can also run `sandboxd serve --listen tcp://127.0.0.1:7522` inside WSL2 directly. Then from Windows, pass a drive path (`D:\proj\app`) or an UNC path (`\\wsl.localhost\Ubuntu\home\me\proj`). The SDK translates them to the WSL2 daemon paths. Volume `hostPath` values use the same translation. Use `pathStyle: "posix"` to pass paths through unchanged.

## Tests

```bash
npm test
```

The tests use a local mock daemon and do not require `sandboxd`. An optional live MCP test runs when `SANDBOX_MCP_LIVE_ROOT` and `SANDBOX_MCP_LIVE_ENDPOINT` are set.
