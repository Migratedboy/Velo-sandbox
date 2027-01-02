# MCP structured output and progress

See also [mcp.md](mcp.md).

## Structured output

Tools declare JSON Schema input and output schemas. `tools/call` returns structured content (`structuredContent`) plus a short text summary in `content`; it does not send a duplicate full JSON payload in text. The summary points clients to `structuredContent`.

Large results are bounded by `--max-result-bytes` (default 1048576, minimum 65536). Truncation order: strip file contents, trim `stdout`/`stderr`, then drop trailing warnings/diff entries. Truncated results set `resultTruncated: true`.

## Progress

If a request includes a progress token, `sandbox_run` coalesces sandbox stdout/stderr chunks into `notifications/progress` messages at most once per `--progress-interval-ms`, then flushes a final batch before returning. Each message is capped at 4096 bytes. Progress stops on cancellation. Without a progress token, no progress notifications are sent.