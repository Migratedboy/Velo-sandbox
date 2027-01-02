# MCP session ownership and lifetime

See also [mcp.md](mcp.md).

The server keeps an in-memory map of owned sandbox IDs. Only sessions in this map can be used by `sandbox_diff`, `sandbox_commit`, `sandbox_kill`, or continued `sandbox_run`. Unknown IDs return `SANDBOX_NOT_OWNED` without contacting the daemon.

If the daemon returns `NOT_FOUND` (for example, after the idle reaper expires a sandbox), the handle is removed and the tool returns `NOT_FOUND` with a message to start a new sandbox.

Sessions are not persisted. A restarted MCP server starts with an empty list and does not recognize old sandbox IDs. Orphaned daemon sessions are cleaned up by the daemon idle reaper (`--idle-ttl`, default 1800 s; auto-started daemon default 600 s).

Operations on one sandbox are serialized in FIFO order; different sandboxes run in parallel.