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

| Input | Default | Description |
|---|---|---|
| `version` | `latest` | Release/npm version to install in normal mode. |
| `command` | `node --test` | Test command line. |
| `runtime` | `node` | Runtime name passed to `sb test`. |
| `workspace` | `.` | Workspace path. |
| `shards` | `1` | Shard count (1-64). |
| `cwd` | `.` | Relative working directory inside workspace. |
| `files` | empty | Newline-separated target globs. |
| `timeout-ms` | `30000` | Per-shard timeout in ms. |
| `memory-mib` | empty | Per-shard memory cap. |
| `cpu` | empty | Per-shard CPU cap. |
| `network-allow` | empty | Newline-separated `host[:port]` entries. |
| `secrets` | empty | Newline-separated secret names. Secret values come from repository/environment secrets by name. |
| `env` | empty | Newline-separated `KEY=VALUE` pairs. |
| `report` | `junit` | Report format: `junit`, `json`, or `text`. |
| `report-path` | `sandbox-report.xml` | Runner path for the report. |
| `allow-degraded-fs` | `false` | Allow degraded FS fallback. |
| `upload-artifact` | `true` | Upload report and daemon log. |
| `artifact-name` | `sandbox-report` | Artifact name. |
| `use-local` | `false` | Use local checkout instead of release. |

## Outputs

- `result`: `passed` or `failed`
- `exit-code`: `0`, `1`, or `2`
- `report-path`: absolute path to report file
- `daemon-log`: path to daemon log

## Normal mode

By default (`use-local: false`), the action installs the daemon and SDK from the release tarball `nimpbox-<version>.tgz` (default `latest`). It verifies checksums from `SHA256SUMS`. Use `version` to pin a release (for example `0.2.1`).

## Local mode

Set `use-local: true` to build the daemon and SDK from the checkout. This mode is for repository self-tests. It cross-compiles the Linux daemon binary during the run.

## Troubleshooting

- **Overlay mount denied (Linux):** standard GitHub-hosted `ubuntu-latest` may deny overlay mounts. Use a privileged container or a self-hosted runner.
- **No WSL distro (Windows):** install and set a default distro before the action runs.
- **Missing Node.js 20 (self-hosted):** install Node.js 20 first.
- **Secrets on forks:** fork pull requests do not receive repository secrets; missing secrets fail clearly.

## Secrets

Secrets are read from environment variables by name. Fork pull requests do not receive repository secrets, so missing secrets fail clearly.

## Runner requirements

The action runs the sandbox daemon on the runner. Each operating system has different needs.

- Linux: the daemon mounts an overlay filesystem inside a user namespace. This needs unprivileged user namespaces and overlayfs support. Standard GitHub-hosted `ubuntu-latest` runners may deny the overlay mount. Use a self-hosted Linux runner with these features enabled, or run the job in a privileged container (as the repository self-test does).
- macOS: the daemon uses the Seatbelt backend. GitHub-hosted `macos-latest` runners work without extra setup.
- Windows: the daemon runs a Linux build of itself inside WSL2. A Linux distro must be installed and set as the default. GitHub-hosted `windows-latest` runners do not include a distro, so you must install one first (for example, import an Ubuntu rootfs and run `wsl --set-default Ubuntu`). Self-hosted Windows runners with WSL2 and a distro also work.
- The action is composite and needs Node.js 20 on the runner. GitHub-hosted runners include it. Self-hosted runners must install Node.js 20 before the action runs.

### Tested combinations

| Runner | Mode | Status |
|---|---|---|
| `ubuntu-latest` in a privileged `golang:1.23-bookworm` container | use-local and normal | Works |
| `macos-latest` | use-local and normal | Works |
| `windows-latest` with an imported Ubuntu WSL2 distro | use-local and normal | Works |
| `ubuntu-latest` without a privileged container | any | Fails: overlay mount denied |
