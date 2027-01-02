# GitHub Action

Use the composite action to run sharded tests inside nimpbox on GitHub Actions.

## Minimal workflow

```yaml
name: Tests
on: [push, pull_request]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
      - uses: Migratedboy/nimpbox@v1
        with:
          command: node --test
          workspace: examples/task-cli
          shards: 2
```

## Inputs

See `docs/plan/phase-3-github-action.md` section 3.1 for the full input table.

## Outputs

- `result`: passed or failed
- `exit-code`: 0, 1, or 2
- `report-path`: absolute path to report file
- `daemon-log`: path to daemon log

## Local mode

Set `use-local: true` to build the daemon and SDK from the checkout. This mode is for repository self-tests.

## Secrets

Secrets are read from environment variables by name. Fork pull requests do not receive repository secrets, so missing secrets fail clearly.

## Runner requirements

Linux runners need unprivileged user namespaces and overlayfs mounts inside a user namespace. Standard GitHub-hosted `ubuntu-latest` runners may deny overlay mounts; use a self-hosted runner or a privileged container in that case. macOS runners use the Seatbelt backend. Windows runners need WSL2 with a Linux distro installed.
