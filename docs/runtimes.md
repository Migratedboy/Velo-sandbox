# Runtimes

## Supported runtimes

- `node` (default)
- `python`
- `bash`
- `ruby`
- `php`
- `go`
- `rust`
- `java`

## Aliases

Aliases such as `node22`, `python3`, `ruby3`, and `php8` are accepted.

## File-based runtimes

Go, Rust, and Java use a file-based execution model: source is written to a temp file and compiled/run.

- Java source must define a `public class Main`, or no public class (the runtime saves the source as `Main.java`).

## Resolution

The daemon resolves the runtime binary on its host. On Windows via WSL2, the launcher finds a real Linux `node` binary before it starts the daemon. See [windows-wsl.md](windows-wsl.md).

## Clean environment

See [isolation.md](isolation.md). The runtime receives only a minimal set of environment variables. Host environment variables never enter the sandbox. Extra variables can be passed per run through `env`. Keys must be valid POSIX variable names.