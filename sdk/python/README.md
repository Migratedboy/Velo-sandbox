<p align="center">
  <img src="../../assets/logo.png" alt="nimpbox logo" width="120">
</p>

# nimpbox (Python)

Synchronous Python client for the local `sandboxd` daemon. It uses only the Python standard library. The PyPI distribution name is `nimpbox`; the import module name stays `sandbox_engine`.

## Use

```python
from sandbox_engine import Sandbox

sb = Sandbox(workspace="/tmp/project", runtime="python")
result = sb.run("print('hello')")
print(result.stdout)
print(result.file_diffs)
sb.commit()  # apply changed files to the host; or sb.kill() to discard them
```

`run()` creates the sandbox on the first call. Later calls continue in the same sandbox. `commit()` applies changed files, symlinks, permission modes, and directories, then closes the sandbox. `kill()` discards all writes and is safe to call again. A `with Sandbox(...) as sb:` block calls `kill()` on exit if the sandbox is still open.

## Options

`Sandbox(workspace, ...)` accepts:

| Argument | Default | Meaning |
|---|---|---|
| `runtime` | `"node"` | `node`, `python`, `bash`, `ruby`, `php`, `go`, `rust`, `java`, or a runtime on the daemon `PATH`. Java source must define `Main` or no public class. |
| `cwd` | `"."` | Working directory inside the workspace |
| `timeout_ms` | daemon default (5000) | Wall-clock timeout per run |
| `max_memory_mib` | daemon default (512) | RAM cap |
| `max_cpu_cores` | daemon default (1.0) | CPU cap, with burst on cgroup v2 |
| `endpoint` | env or OS default | `unix:///path` or `tcp://127.0.0.1:port` |
| `socket_path` | - | Shortcut for `unix://` + path |
| `token` | `SANDBOX_ENGINE_TOKEN` | Shared token for daemon auth |
| `request_timeout_ms` | derived from run timeout | Socket timeout per request |
| `path_style` | `"auto"` | `"auto"` maps Windows drive paths to `/mnt/<drive>` for a WSL2 daemon (workspace and volume `hostPath`) |
| `env` | - | Extra environment variables merged on top of the clean base env |

`run()` and `run_stream()` also accept `volumes`, `secrets`, and `network_allow` per run:

- `volumes`: list of `{"hostPath", "sandboxPath", "readOnly"}` dicts. `sandboxPath` must be relative.
- `secrets`: list of secret names. Each becomes `SANDBOX_SECRET_<NAME>` in the sandbox env; values are redacted to `***`.
- `network_allow`: list of `"host:port"` targets. Empty means deny all. On Linux this is enforced by a host filtering CONNECT proxy exposed through `HTTP_PROXY`/`HTTPS_PROXY` (socket bind-mounted at `/tmp/sandbox-proxy.sock`); only proxy-aware clients are filtered, and raw sockets bypass it.

`run_stream(code, on_stdout=..., on_stderr=..., ...)` runs code with streaming output and calls the callbacks as chunks arrive. The returned `RunResult` also contains the full accumulated `stdout` and `stderr`.

Endpoint resolution order: `endpoint`, `socket_path`, `SANDBOX_ENGINE_ENDPOINT`, `SANDBOX_ENGINE_SOCKET`, then `tcp://127.0.0.1:7522` on Windows or `unix:///tmp/sandbox-engine.sock` elsewhere.

`run(code, runtime=..., cwd=..., timeout_ms=..., max_memory_mib=..., max_cpu_cores=...)` returns `RunResult` with snake_case fields: `sandbox_id`, `stdout`, `stderr`, `exit_code`, `duration_ms`, `timed_out`, `truncated`, `warm_hit`, `warnings`, `file_diffs`. Each `FileDiff` has `path`, `change`, `size`, `content`, `content_omitted`, `kind` (`file`, `symlink`, or `directory`; defaults to `file`), `mode` (octal text), `target` (symlink destination), and `content_base64` (raw bytes for binary files within the content limit). Errors raise `SandboxError` with `code`, `message`, and `request_id`. Common codes: `INVALID_REQUEST`, `BAD_REQUEST`, `NOT_FOUND`, `UNSUPPORTED`, `SANDBOX_SETUP`, `UNAUTHORIZED`, `IO_ERROR`, `TIMEOUT`, `CONNECTION_ERROR`, `INTERNAL`, `CONFLICT`.

## Test

```sh
cd sdk/python
PYTHONPATH=src python3 -m unittest discover -s tests -v
```

Set `PYTHONPATH=/mnt/d/new\ project/sdk/python/src` inside WSL2 to use the package without installing it.

To install the wheel locally, run `python3 -m pip install .` or build a wheel with `setuptools.build_meta` and install it with pip.

The daemon also supports `--audit-log FILE` to append one JSON audit line per request.
