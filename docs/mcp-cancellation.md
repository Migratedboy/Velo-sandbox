# MCP cancellation

See also [mcp.md](mcp.md).

Cancellation uses the standard MCP `notifications/cancelled` notification (the official client sends it when an `AbortSignal` is aborted).

- **Queued call:** removed from that sandbox's queue and returns `CANCELLED`; no daemon call is made and nothing is killed.
- **Active `sandbox_run`:** the server sends `KILL` for that sandbox, stops progress notifications, returns `CANCELLED`, and removes its handle. Pending changes in that sandbox are discarded. Other sandboxes and queued work on them continue.
- **Active `sandbox_diff` / `sandbox_commit`:** the server does not kill the sandbox automatically because commit may have applied changes partially. The in-flight call is allowed to settle; state may be uncertain, and the session remains or is removed only on success/`NOT_FOUND`.
- **Active `sandbox_kill`:** cancellation is a no-op while the kill is in flight; call again if needed.

With the official SDK, a cancelled request has no JSON-RPC response (per MCP cancellation semantics); the server still performs cleanup and kills the active sandbox. Progress stops on cancellation.