# MCP auto-start and shutdown

See also [mcp.md](mcp.md).

## Auto-start

With `--auto-start`, the server pings the endpoint with a 1.5 s timeout. If unreachable and the endpoint is local (`unix:///...` or loopback TCP), it spawns:

```
sandboxd serve --listen <endpoint> --idle-ttl <auto-start-idle-ttl>
```

The token is passed through the child environment as `SANDBOX_ENGINE_TOKEN` only when configured. The server waits up to 10 s for `PING` (retries every 250 ms). If the child exits before readiness but a daemon answers `PING`, the server adopts that daemon and does not own it. If the child stays alive but PING times out, the server kills the child and returns `DAEMON_UNAVAILABLE` with the daemon log tail.

## Shutdown

On shutdown from stdin EOF/close, `SIGINT`, or `SIGTERM`, the server kills all owned sandboxes (best effort, bounded to about 3 s), then stops the daemon only if this server started it (`SIGTERM`, wait up to 3 s, then `SIGKILL`). It never stops a daemon it did not start. A second signal forces exit.