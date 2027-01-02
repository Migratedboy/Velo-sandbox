# sb test reports

See also [testing.md](testing.md).

## Reporters

- `text` (default) – streams child output and prints a summary.
- `json` – writes JSON report (schema version 1).
- `junit` – writes JUnit XML.

## JSON schema (version 1)

```json
{
  "schemaVersion": 1,
  "ok": false,
  "exitCode": 1,
  "durationMs": 1840,
  "workspace": "/abs/project",
  "runtime": "node",
  "cwd": ".",
  "shards": 4,
  "command": ["node", "--test"],
  "targets": ["test/a.test.js", "test/b.test.js"],
  "shardResults": [
    {
      "index": 0,
      "total": 4,
      "targets": ["test/a.test.js"],
      "resolvedCommand": ["node", "--test", "test/a.test.js"],
      "skipped": false,
      "cancelled": false,
      "ok": true,
      "exitCode": 0,
      "durationMs": 1200,
      "timedOut": false,
      "truncated": false,
      "warmHit": true,
      "stdout": "...",
      "stderr": "...",
      "warnings": [],
      "fileDiffs": []
    }
  ]
}
```

`shardResults` has one entry per shard index, including skipped empty shards. Failed shards include `error: { code, message }`. `resolvedCommand` is the argv after target substitution and shell quoting.

## JUnit

JUnit v1 reports shard-level results: one `<testsuite>` and one `<testcase>` per shard. Per-test adapters are planned after v1. XML escapes `& < > " '` and strips invalid control characters. Failure text is capped at 64 KiB with a truncation marker.

## Output files

- `--output FILE` – write the report atomically to a file.
- `--summary-json FILE` – also write the JSON report to this file.
- `--plan-json FILE` – write the shard plan as JSON.
- `--dry-run` – print the shard plan and exit without running.