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

- Linux: requires unprivileged user namespaces and overlayfs mounts inside a user namespace. Standard GitHub-hosted `ubuntu-latest` runners may deny overlay mounts, so use a self-hosted runner or a privileged container.
- macOS: uses the Seatbelt backend. GitHub-hosted `macos-latest` works.
- Windows: requires WSL2 with a Linux distro installed. GitHub-hosted `windows-latest` runners do not ship a distro, so the action cannot run there.
- The action itself is composite and needs Node.js 20 on the runner. GitHub-hosted runners include it; self-hosted runners must install it.
