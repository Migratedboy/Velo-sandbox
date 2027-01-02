# Selective network (`networkAllow`)

## What it is

Allowed outbound targets as `host:port`. Empty means deny all.

## Linux

A host-side filtering HTTP/HTTPS CONNECT proxy is exposed to the sandbox through `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (set to `http://127.0.0.1:8118`). The proxy's Unix socket is bind-mounted into the sandbox at `/tmp/sandbox-proxy.sock`. Each sandbox has its own host-side proxy socket and allow file under its session directory, so concurrent sandboxes do not share an allow list.

Only proxy-aware clients are filtered: programs that ignore these env vars (or use raw sockets) bypass it. The proxy covers CONNECT (HTTPS) and plain HTTP forwarding.

## macOS

Enforced by Seatbelt. Seatbelt only accepts `*` or `localhost` as the host. Loopback IPs are normalized to `localhost`. Other hosts/IPs are ignored with a warning.

## SDK usage

```ts
const sb = new Sandbox({
  workspace: "/path/to/project",
  networkAllow: ["example.com:443"],
});
```

## Caveats

- Without `networkAllow`, no proxy env is set and `AF_INET`/`AF_INET6` sockets are denied.
- Raw sockets bypass the allow list. This is not a full network firewall.