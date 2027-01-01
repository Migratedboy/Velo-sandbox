from __future__ import annotations

import json
import ntpath
import os
import re
import socket
import struct
import sys
import uuid
from dataclasses import dataclass
from typing import Any, Optional
from urllib.parse import urlsplit

from .errors import SandboxError
from .types import DiffResult, RunResult

MAX_FRAME_BYTES = 16 << 20


@dataclass(frozen=True)
class _Endpoint:
    kind: str
    path: str = ""
    host: str = ""
    port: int = 0


def parse_endpoint(endpoint: str) -> _Endpoint:
    value = endpoint.strip()
    if value.startswith("unix://"):
        path = value[len("unix://") :]
        if not path:
            raise SandboxError("INVALID_REQUEST", "unix:// endpoint requires a socket path")
        return _Endpoint(kind="unix", path=path)
    if value.startswith("/"):
        return _Endpoint(kind="unix", path=value)
    if value.startswith("tcp://"):
        try:
            parsed = urlsplit(value)
            port = parsed.port
        except ValueError as exc:
            raise SandboxError("INVALID_REQUEST", f"invalid TCP endpoint: {endpoint}") from exc
        if not parsed.hostname or not port:
            raise SandboxError("INVALID_REQUEST", f"TCP endpoint needs a host and port: {endpoint}")
        return _Endpoint(kind="tcp", host=parsed.hostname, port=port)
    match = re.match(r"^(.+):(\d+)$", value)
    if match:
        port = int(match.group(2))
        if 1 <= port <= 65535:
            return _Endpoint(kind="tcp", host=match.group(1), port=port)
    raise SandboxError("INVALID_REQUEST", f"unsupported endpoint: {endpoint}")


def resolve_endpoint(endpoint: Optional[str] = None, socket_path: Optional[str] = None) -> str:
    if endpoint:
        return endpoint
    if socket_path:
        return f"unix://{socket_path}"
    env_endpoint = os.environ.get("SANDBOX_ENGINE_ENDPOINT")
    if env_endpoint:
        return env_endpoint
    env_socket = os.environ.get("SANDBOX_ENGINE_SOCKET")
    if env_socket:
        return f"unix://{env_socket}" if env_socket.startswith("/") else env_socket
    if sys.platform == "win32":
        return "tcp://127.0.0.1:7522"
    return "unix:///tmp/sandbox-engine.sock"


def windows_path_to_wsl(workspace: str) -> str:
    """Map a Windows drive or WSL UNC path to the path the WSL2 daemon sees."""
    unc = re.match(r"^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+\\(.*)$", workspace, re.IGNORECASE)
    if unc:
        return "/" + unc.group(1).replace("\\", "/")
    drive = re.match(r"^([A-Za-z]):[\\/](.*)$", workspace)
    if drive:
        rest = drive.group(2).replace("\\", "/").lstrip("/")
        return f"/mnt/{drive.group(1).lower()}" + (f"/{rest}" if rest else "")
    return workspace.replace("\\", "/")


def normalize_workspace(workspace: str, style: str = "auto", *, platform: Optional[str] = None) -> str:
    if style not in ("auto", "posix", "windows"):
        raise SandboxError("INVALID_REQUEST", f"unsupported pathStyle: {style}")
    if not workspace:
        raise SandboxError("INVALID_REQUEST", "workspace is required")
    if style == "posix":
        return workspace
    plat = platform if platform is not None else sys.platform
    if plat != "win32":
        return os.path.abspath(workspace)
    if style == "windows":
        absolute = workspace if ntpath.isabs(workspace) else os.path.abspath(workspace)
        return windows_path_to_wsl(absolute)
    # auto on Windows: accept WSL-style POSIX paths as-is; translate drive/UNC paths.
    if workspace.startswith("/"):
        return workspace
    absolute = workspace if ntpath.isabs(workspace) else os.path.abspath(workspace)
    return windows_path_to_wsl(absolute)


def map_host_path(host_path: str, style: str = "auto", *, platform: Optional[str] = None) -> str:
    """Map a volume host path the same way as the workspace path."""
    if style == "posix":
        return host_path
    plat = platform if platform is not None else sys.platform
    if plat != "win32":
        return host_path
    if style == "auto" and host_path.startswith("/"):
        return host_path
    absolute = host_path if ntpath.isabs(host_path) else os.path.abspath(host_path)
    return windows_path_to_wsl(absolute)


def _map_volumes(volumes: list[dict[str, Any]], style: str) -> list[dict[str, Any]]:
    mapped: list[dict[str, Any]] = []
    for volume in volumes:
        item = dict(volume)
        host_path = item.get("hostPath")
        if isinstance(host_path, str):
            item["hostPath"] = map_host_path(host_path, style)
        mapped.append(item)
    return mapped


def _recv_exact(sock: socket.socket, length: int) -> bytes:
    data = bytearray()
    while len(data) < length:
        chunk = sock.recv(length - len(data))
        if not chunk:
            raise EOFError
        data.extend(chunk)
    return bytes(data)


def call_daemon(
    endpoint_string: str,
    op: str,
    payload: Any,
    token: Optional[str],
    timeout_ms: int,
) -> dict[str, Any]:
    """Send one framed request, read one framed response, and close the socket."""
    endpoint = parse_endpoint(endpoint_string)
    req_id = str(uuid.uuid4())
    request: dict[str, Any] = {"reqId": req_id, "op": op, "payload": payload}
    if token:
        request["token"] = token
    body = json.dumps(request, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(body) > MAX_FRAME_BYTES:
        raise SandboxError(
            "INVALID_REQUEST",
            f"request of {len(body)} bytes exceeds frame limit {MAX_FRAME_BYTES}",
            req_id,
        )
    frame = struct.pack(">I", len(body)) + body
    timeout_s = max(0.001, timeout_ms / 1000.0)
    sock: Optional[socket.socket] = None
    try:
        if endpoint.kind == "unix":
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(timeout_s)
            sock.connect(endpoint.path)
        else:
            sock = socket.create_connection((endpoint.host, endpoint.port), timeout=timeout_s)
            sock.settimeout(timeout_s)
        sock.sendall(frame)
        header = _recv_exact(sock, 4)
        length = struct.unpack(">I", header)[0]
        if length == 0 or length > MAX_FRAME_BYTES:
            raise SandboxError("IO_ERROR", f"invalid response frame length {length}", req_id)
        raw = _recv_exact(sock, length)
        try:
            response = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise SandboxError("IO_ERROR", f"invalid response JSON: {exc}", req_id) from exc
    except SandboxError:
        raise
    except (socket.timeout, TimeoutError):
        raise SandboxError("TIMEOUT", f"{op} timed out after {timeout_ms} ms", req_id) from None
    except EOFError:
        raise SandboxError("IO_ERROR", "daemon closed the connection before a full response", req_id) from None
    except OSError as exc:
        raise SandboxError("CONNECTION_ERROR", f"cannot reach sandboxd at {endpoint_string}: {exc}", req_id) from None
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    if not isinstance(response, dict):
        raise SandboxError("IO_ERROR", "daemon response is not a JSON object", req_id)
    if response.get("reqId") != req_id:
        raise SandboxError("IO_ERROR", "daemon response reqId does not match request", req_id)
    if not response.get("ok"):
        error = response.get("error") if isinstance(response.get("error"), dict) else {}
        raise SandboxError(
            str(error.get("code") or "INTERNAL"),
            str(error.get("message") or "unknown daemon error"),
            req_id,
        )
    return response


class Sandbox:
    """Synchronous client for one ephemeral sandbox.

    Example:
        sb = Sandbox(workspace="/tmp/project", runtime="python")
        result = sb.run("print('hello')")
        sb.commit()  # or sb.kill() to discard the writes
    """

    def __init__(
        self,
        workspace: str,
        *,
        runtime: str = "node",
        cwd: str = ".",
        timeout_ms: Optional[int] = None,
        max_memory_mib: Optional[int] = None,
        max_cpu_cores: Optional[float] = None,
        env: Optional[dict[str, str]] = None,
        endpoint: Optional[str] = None,
        socket_path: Optional[str] = None,
        token: Optional[str] = None,
        request_timeout_ms: Optional[int] = None,
        path_style: str = "auto",
    ) -> None:
        self._workspace = normalize_workspace(workspace, path_style)
        self._path_style = path_style
        self._runtime = runtime
        self._cwd = cwd
        self._timeout_ms = timeout_ms
        self._max_memory_mib = max_memory_mib
        self._max_cpu_cores = max_cpu_cores
        self._env = dict(env) if env else None
        self._endpoint = resolve_endpoint(endpoint=endpoint, socket_path=socket_path)
        self._token = token if token is not None else os.environ.get("SANDBOX_ENGINE_TOKEN")
        self._request_timeout_ms = request_timeout_ms
        self._sandbox_id: Optional[str] = None

    @property
    def id(self) -> Optional[str]:
        """Current daemon sandbox id, or None before the first run or after commit/kill."""
        return self._sandbox_id

    def run(
        self,
        code: str,
        *,
        runtime: Optional[str] = None,
        cwd: Optional[str] = None,
        timeout_ms: Optional[int] = None,
        max_memory_mib: Optional[int] = None,
        max_cpu_cores: Optional[float] = None,
        env: Optional[dict[str, str]] = None,
        volumes: Optional[list[dict[str, Any]]] = None,
        secrets: Optional[list[str]] = None,
        network_allow: Optional[list[str]] = None,
    ) -> RunResult:
        """Run code. The first call creates the sandbox; later calls continue in it."""
        if not isinstance(code, str) or len(code) == 0:
            raise SandboxError("INVALID_REQUEST", "code is required")
        payload: dict[str, Any] = {
            "code": code,
            "runtime": runtime if runtime is not None else self._runtime,
            "cwd": cwd if cwd is not None else self._cwd,
        }
        if self._sandbox_id:
            payload["sandboxId"] = self._sandbox_id
        else:
            payload["workspace"] = self._workspace

        effective_timeout = timeout_ms if timeout_ms is not None else self._timeout_ms
        effective_memory = max_memory_mib if max_memory_mib is not None else self._max_memory_mib
        effective_cpu = max_cpu_cores if max_cpu_cores is not None else self._max_cpu_cores
        if effective_timeout is not None:
            payload["timeoutMs"] = effective_timeout
        if effective_memory is not None:
            payload["maxMemoryMiB"] = effective_memory
        if effective_cpu is not None:
            payload["maxCpuCores"] = effective_cpu

        merged_env: dict[str, str] = {}
        if self._env:
            merged_env.update(self._env)
        if env:
            merged_env.update(env)
        if merged_env:
            payload["env"] = merged_env
        if volumes:
            payload["volumes"] = _map_volumes(volumes, self._path_style)
        if secrets:
            payload["secrets"] = secrets
        if network_allow:
            payload["networkAllow"] = network_allow

        raw = self._call("RUN", payload, max(10_000, (effective_timeout or 5000) + 5000))
        self._sandbox_id = raw["sandboxId"]
        return RunResult.from_wire(raw)

    def run_stream(
        self,
        code: str,
        *,
        on_stdout=None,
        on_stderr=None,
        runtime: Optional[str] = None,
        cwd: Optional[str] = None,
        timeout_ms: Optional[int] = None,
        max_memory_mib: Optional[int] = None,
        max_cpu_cores: Optional[float] = None,
        env: Optional[dict[str, str]] = None,
        volumes: Optional[list[dict[str, Any]]] = None,
        secrets: Optional[list[str]] = None,
        network_allow: Optional[list[str]] = None,
    ) -> RunResult:
        """Run code with streaming output."""
        if not isinstance(code, str) or len(code) == 0:
            raise SandboxError("INVALID_REQUEST", "code is required")
        payload: dict[str, Any] = {
            "code": code,
            "runtime": runtime if runtime is not None else self._runtime,
            "cwd": cwd if cwd is not None else self._cwd,
            "stream": True,
        }
        if self._sandbox_id:
            payload["sandboxId"] = self._sandbox_id
        else:
            payload["workspace"] = self._workspace
        effective_timeout = timeout_ms if timeout_ms is not None else self._timeout_ms
        if effective_timeout is not None:
            payload["timeoutMs"] = effective_timeout
        max_memory = max_memory_mib if max_memory_mib is not None else self._max_memory_mib
        if max_memory is not None:
            payload["maxMemoryMiB"] = max_memory
        max_cpu = max_cpu_cores if max_cpu_cores is not None else self._max_cpu_cores
        if max_cpu is not None:
            payload["maxCpuCores"] = max_cpu
        merged_env: dict[str, str] = {}
        if self._env:
            merged_env.update(self._env)
        if env:
            merged_env.update(env)
        if merged_env:
            payload["env"] = merged_env
        if volumes:
            payload["volumes"] = _map_volumes(volumes, self._path_style)
        if secrets:
            payload["secrets"] = secrets
        if network_allow:
            payload["networkAllow"] = network_allow

        # Streaming read loop using call_daemon internals.
        import struct as _struct
        endpoint = parse_endpoint(self._endpoint)
        req_id = str(uuid.uuid4())
        request: dict[str, Any] = {"reqId": req_id, "op": "RUN_STREAM", "payload": payload}
        if self._token:
            request["token"] = self._token
        body = json.dumps(request, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        if len(body) > MAX_FRAME_BYTES:
            raise SandboxError(
                "INVALID_REQUEST",
                f"request of {len(body)} bytes exceeds frame limit {MAX_FRAME_BYTES}",
                req_id,
            )
        frame = _struct.pack(">I", len(body)) + body
        request_timeout_ms = self._request_timeout(max(10_000, (effective_timeout or 5000) + 5000))
        timeout_s = max(0.001, request_timeout_ms / 1000.0)
        sock: Optional[socket.socket] = None
        result: dict[str, Any] = {}
        stdout_parts: list[str] = []
        stderr_parts: list[str] = []
        try:
            if endpoint.kind == "unix":
                sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                sock.settimeout(timeout_s)
                sock.connect(endpoint.path)
            else:
                sock = socket.create_connection((endpoint.host, endpoint.port), timeout=timeout_s)
                sock.settimeout(timeout_s)
            sock.sendall(frame)
            # Read frames.
            buf = bytearray()
            while True:
                # read header
                while len(buf) < 4:
                    chunk = sock.recv(4 - len(buf))
                    if not chunk:
                        raise EOFError
                    buf.extend(chunk)
                length = _struct.unpack(">I", bytes(buf[:4]))[0]
                if length == 0 or length > MAX_FRAME_BYTES:
                    raise SandboxError("IO_ERROR", f"invalid frame length {length}", req_id)
                while len(buf) < 4 + length:
                    chunk = sock.recv(4 + length - len(buf))
                    if not chunk:
                        raise EOFError
                    buf.extend(chunk)
                raw = bytes(buf[4:4 + length])
                del buf[:4 + length]
                try:
                    response = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    raise SandboxError("IO_ERROR", f"invalid response JSON: {exc}", req_id) from exc
                if not isinstance(response, dict):
                    raise SandboxError("IO_ERROR", "daemon response is not a JSON object", req_id)
                if response.get("reqId") != req_id:
                    raise SandboxError("IO_ERROR", "daemon response reqId does not match request", req_id)
                if not response.get("ok"):
                    err = response.get("error") if isinstance(response.get("error"), dict) else {}
                    raise SandboxError(str(err.get("code") or "INTERNAL"), str(err.get("message") or "unknown"), req_id)
                p = response.get("payload")
                if isinstance(p, dict):
                    if p.get("type") == "stdout":
                        data = p.get("data", "")
                        stdout_parts.append(data)
                        if on_stdout:
                            on_stdout(data)
                    elif p.get("type") == "stderr":
                        data = p.get("data", "")
                        stderr_parts.append(data)
                        if on_stderr:
                            on_stderr(data)
                    elif p.get("type") == "done":
                        result = p
                        break
        except SandboxError:
            raise
        except (socket.timeout, TimeoutError):
            raise SandboxError("TIMEOUT", f"stream timed out", req_id) from None
        except EOFError:
            raise SandboxError("IO_ERROR", "closed early", req_id) from None
        except OSError as exc:
            raise SandboxError("CONNECTION_ERROR", f"cannot reach sandboxd: {exc}", req_id) from None
        finally:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
        if not result or not isinstance(result.get("sandboxId"), str) or not result["sandboxId"]:
            raise SandboxError("IO_ERROR", "stream ended without a done frame", req_id)
        self._sandbox_id = result["sandboxId"]
        return RunResult.from_wire({
            "sandboxId": result.get("sandboxId"),
            "stdout": "".join(stdout_parts),
            "stderr": "".join(stderr_parts),
            "exitCode": result.get("exitCode", 0),
            "durationMs": result.get("durationMs", 0),
            "timedOut": result.get("timedOut", False),
            "truncated": result.get("truncated", False),
            "warmHit": result.get("warmHit", False),
            "warnings": result.get("warnings", []),
            "fileDiffs": result.get("fileDiffs", []),
        })

    def diff(self) -> DiffResult:
        """Inspect changed files without modifying the host workspace."""
        sandbox_id = self._require_sandbox("diff")
        return DiffResult.from_wire(self._call("GET_DIFF", {"sandboxId": sandbox_id}, 30_000))

    def commit(self) -> DiffResult:
        """Apply changed files, symlinks, modes, and directories to the host workspace and destroy the sandbox."""
        sandbox_id = self._require_sandbox("commit")
        raw = self._call("COMMIT", {"sandboxId": sandbox_id}, 30_000)
        self._sandbox_id = None
        return DiffResult.from_wire(raw)

    def kill(self) -> None:
        """Discard the sandbox and all of its writes. Safe to call more than once."""
        sandbox_id = self._sandbox_id
        if not sandbox_id:
            return
        try:
            call_daemon(
                self._endpoint,
                "KILL",
                {"sandboxId": sandbox_id},
                self._token,
                self._request_timeout(5_000),
            )
            self._sandbox_id = None
        except SandboxError as exc:
            if exc.code == "NOT_FOUND":
                self._sandbox_id = None
                return
            raise

    def __enter__(self) -> "Sandbox":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if not self._sandbox_id:
            return
        try:
            self.kill()
        except Exception:
            if exc_type is None:
                raise

    def _request_timeout(self, default_ms: int) -> int:
        return default_ms if self._request_timeout_ms is None else self._request_timeout_ms

    def _call(self, op: str, payload: dict[str, Any], default_timeout_ms: int) -> dict[str, Any]:
        response = call_daemon(self._endpoint, op, payload, self._token, self._request_timeout(default_timeout_ms))
        raw = response.get("payload")
        if not isinstance(raw, dict) or not isinstance(raw.get("sandboxId"), str) or not raw["sandboxId"]:
            raise SandboxError("IO_ERROR", f"{op} response is missing sandboxId", str(response.get("reqId", "")))
        return raw

    def _require_sandbox(self, action: str) -> str:
        if not self._sandbox_id:
            raise SandboxError("INVALID_REQUEST", f"cannot {action}: no active sandbox; call run() first")
        return self._sandbox_id
