# IPC protocol

## Transport

One request per connection. Frame = 4-byte big-endian length + UTF-8 JSON. Maximum frame = 16 MiB.

## Request

```json
{
  "reqId": "uuid",
  "op": "RUN",
  "payload": { },
  "token": "optional shared secret"
}
```

Ops: `RUN`, `GET_DIFF`, `COMMIT`, `KILL`, `PING`.

## Response

```json
{ "reqId": "uuid", "ok": true, "payload": { } }
{ "reqId": "uuid", "ok": false, "error": { "code": "SANDBOX_SETUP", "message": "..." } }
```

## RUN payload

```json
{
  "sandboxId": "sb_...",
  "workspace": "/abs/path",
  "code": "console.log(1)",
  "runtime": "node",
  "cwd": "subdir",
  "timeoutMs": 5000,
  "maxMemoryMiB": 512,
  "maxCpuCores": 1.0,
  "env": { "FOO": "bar" },
  "volumes": [{ "hostPath": "/host/dir", "sandboxPath": "vol", "readOnly": false }],
  "secrets": ["API_KEY"],
  "networkAllow": ["example.com:443"]
}
```

`sandboxId` is omitted on the first run.

## RUN result

```json
{
  "sandboxId": "sb_...",
  "stdout": "...",
  "stderr": "...",
  "exitCode": 0,
  "durationMs": 1.53,
  "timedOut": false,
  "truncated": false,
  "warmHit": true,
  "warnings": ["..."],
  "fileDiffs": []
}
```

## Other ops

- `GET_DIFF` / `COMMIT` payload: `{ "sandboxId": "sb_..." }` -> `{ "sandboxId": "...", "files": [...] }`
- `KILL` payload: `{ "sandboxId": "sb_..." }` -> `{ "sandboxId": "...", "killed": true }`
- `PING` payload: none -> `{ "version": "0.2.1", "platform": "linux", "protocol": "sandbox-engine/1" }`

## Sessions

Session ids are random (`sb_` + 16 hex characters). Unknown sandbox ids return `NOT_FOUND` for diff/commit; `kill()` treats that as already discarded. PING also reports available runtimes (`runtimes`).