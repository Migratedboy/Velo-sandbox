# Audit logging

## What it is

`--audit-log FILE` appends one JSON audit line per request to the given file.

## Usage

```bash
sandboxd serve --listen unix:///tmp/sandbox-engine.sock --audit-log /var/log/sandbox-audit.jsonl
```

## Output

Each request produces one JSON line. The file is appended to, so it can be collected by log shippers.