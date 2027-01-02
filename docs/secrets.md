# Secrets

## What they are

Secret names to inject from the daemon's secrets provider. Each name becomes `SANDBOX_SECRET_<NAME>` in the sandbox environment. Values are redacted to `***` in stdout/stderr.

## Daemon setup

Use `--secrets-file FILE`. The file is JSON mapping secret names to values. Accepts Unix and Windows/WSL paths.

## SDK usage

```ts
const sb = new Sandbox({
  workspace: "/path/to/project",
  secrets: ["API_KEY"],
});
```

## Redaction

Values are redacted to `***` in stdout and stderr. The sandbox receives the real value through `SANDBOX_SECRET_<NAME>`.