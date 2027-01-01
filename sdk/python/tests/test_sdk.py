from __future__ import annotations

import json
import socket
import struct
import sys
import threading
import time
import unittest
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from sandbox_engine import DiffResult, FileDiff, Sandbox, SandboxError
from sandbox_engine.client import map_host_path, normalize_workspace, parse_endpoint


def _recv_exact(conn: socket.socket, length: int) -> bytes:
    data = bytearray()
    while len(data) < length:
        chunk = conn.recv(length - len(data))
        if not chunk:
            raise EOFError("closed")
        data.extend(chunk)
    return bytes(data)


class MockDaemon:
    def __init__(self, handler: Callable[[dict[str, Any]], dict[str, Any]]) -> None:
        self.handler = handler
        self.requests: list[dict[str, Any]] = []
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(8)
        self.port = self.server.getsockname()[1]
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    @property
    def endpoint(self) -> str:
        return f"tcp://127.0.0.1:{self.port}"

    def _serve(self) -> None:
        self.server.settimeout(0.1)
        while not self._stop.is_set():
            try:
                conn, _ = self.server.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                conn.settimeout(2)
                try:
                    length = struct.unpack(">I", _recv_exact(conn, 4))[0]
                    request = json.loads(_recv_exact(conn, length).decode("utf-8"))
                    self.requests.append(request)
                    response = self.handler(request)
                    if "reqId" not in response:
                        response["reqId"] = request.get("reqId", "")
                    body = json.dumps(response).encode("utf-8")
                    conn.sendall(struct.pack(">I", len(body)) + body)
                except OSError:
                    pass

    def close(self) -> None:
        self._stop.set()
        self.server.close()
        self._thread.join(timeout=2)


def ok(request: dict[str, Any], payload: Any) -> dict[str, Any]:
    return {"reqId": request["reqId"], "ok": True, "payload": payload}


class SandboxTests(unittest.TestCase):
    def test_run_diff_commit_lifecycle(self) -> None:
        def handler(req: dict[str, Any]) -> dict[str, Any]:
            op = req["op"]
            payload = req.get("payload") or {}
            if op == "RUN" and "sandboxId" not in payload:
                return ok(
                    req,
                    {
                        "sandboxId": "sb-1",
                        "stdout": "hello\n",
                        "stderr": "warn\n",
                        "exitCode": 0,
                        "durationMs": 2.5,
                        "timedOut": False,
                        "truncated": False,
                        "warmHit": False,
                        "warnings": ["cgroup unavailable"],
                        "fileDiffs": [
                            {
                                "path": "a.txt",
                                "change": "added",
                                "size": 3,
                                "content": "hi\n",
                            }
                        ],
                    },
                )
            if op == "RUN":
                return ok(req, {"sandboxId": payload["sandboxId"], "stdout": "second\n"})
            if op == "GET_DIFF":
                return ok(req, {"sandboxId": payload["sandboxId"], "files": [{"path": "a.txt", "change": "modified"}]})
            if op == "COMMIT":
                return ok(req, {"sandboxId": payload["sandboxId"], "files": [{"path": "a.txt", "change": "modified"}]})
            if op == "KILL":
                return ok(req, {"sandboxId": payload["sandboxId"], "killed": True})
            raise AssertionError(f"unexpected op {op}")

        daemon = MockDaemon(handler)
        self.addCleanup(daemon.close)
        sb = Sandbox(
            endpoint=daemon.endpoint,
            token="secret-token",
            workspace="/tmp/ws",
            runtime="node",
            cwd="src",
            timeout_ms=7000,
            max_memory_mib=384,
            max_cpu_cores=0.75,
        )
        first = sb.run("console.log('hi')")
        self.assertEqual(first.sandbox_id, "sb-1")
        self.assertEqual(first.stdout, "hello\n")
        self.assertEqual(first.stderr, "warn\n")
        self.assertEqual(first.exit_code, 0)
        self.assertEqual(first.duration_ms, 2.5)
        self.assertFalse(first.timed_out)
        self.assertFalse(first.warm_hit)
        self.assertEqual(first.warnings, ["cgroup unavailable"])
        self.assertEqual(first.file_diffs, [FileDiff("a.txt", "added", 3, "hi\n", False)])
        self.assertEqual(sb.id, "sb-1")

        req = daemon.requests[0]
        self.assertEqual(req["op"], "RUN")
        self.assertEqual(req["token"], "secret-token")
        self.assertEqual(
            req["payload"],
            {
                "code": "console.log('hi')",
                "runtime": "node",
                "cwd": "src",
                "workspace": "/tmp/ws",
                "timeoutMs": 7000,
                "maxMemoryMiB": 384,
                "maxCpuCores": 0.75,
            },
        )

        second = sb.run("print(1)", runtime="python", cwd=".", timeout_ms=9000, max_memory_mib=256, max_cpu_cores=0.5)
        self.assertEqual(second.sandbox_id, "sb-1")
        self.assertEqual(second.stdout, "second\n")
        self.assertEqual(second.stderr, "")
        self.assertEqual(second.file_diffs, [])
        self.assertEqual(daemon.requests[1]["payload"]["sandboxId"], "sb-1")
        self.assertEqual(daemon.requests[1]["payload"]["runtime"], "python")
        self.assertEqual(daemon.requests[1]["payload"]["cwd"], ".")
        self.assertEqual(daemon.requests[1]["payload"]["timeoutMs"], 9000)
        self.assertEqual(daemon.requests[1]["payload"]["maxMemoryMiB"], 256)
        self.assertEqual(daemon.requests[1]["payload"]["maxCpuCores"], 0.5)
        self.assertNotIn("workspace", daemon.requests[1]["payload"])

        diff = sb.diff()
        self.assertIsInstance(diff, DiffResult)
        self.assertEqual(diff.sandbox_id, "sb-1")
        self.assertEqual(diff.files[0].change, "modified")

        committed = sb.commit()
        self.assertEqual(committed.files[0].path, "a.txt")
        self.assertIsNone(sb.id)
        sb.kill()  # no active sandbox: must not send another request
        self.assertEqual([r["op"] for r in daemon.requests], ["RUN", "RUN", "GET_DIFF", "COMMIT"])

        with self.assertRaises(SandboxError) as ctx:
            sb.diff()
        self.assertEqual(ctx.exception.code, "INVALID_REQUEST")
        with self.assertRaises(SandboxError) as ctx:
            sb.commit()
        self.assertEqual(ctx.exception.code, "INVALID_REQUEST")

    def test_kill_discards_and_idempotent(self) -> None:
        def handler(req: dict[str, Any]) -> dict[str, Any]:
            op = req["op"]
            payload = req.get("payload") or {}
            if op == "RUN":
                return ok(req, {"sandboxId": "sb-9", "stdout": "x\n"})
            if op == "KILL":
                return ok(req, {"sandboxId": payload["sandboxId"], "killed": True})
            raise AssertionError(f"unexpected op {op}")

        daemon = MockDaemon(handler)
        self.addCleanup(daemon.close)
        sb = Sandbox(endpoint=daemon.endpoint, workspace="/tmp/ws", runtime="bash")
        sb.run("echo x")
        self.assertEqual(sb.id, "sb-9")
        sb.kill()
        self.assertIsNone(sb.id)
        sb.kill()  # no-op
        self.assertEqual([r["op"] for r in daemon.requests], ["RUN", "KILL"])
        self.assertEqual(daemon.requests[1]["payload"], {"sandboxId": "sb-9"})
        sb.run("echo again")
        self.assertEqual(daemon.requests[2]["payload"]["workspace"], "/tmp/ws")
        self.assertNotIn("sandboxId", daemon.requests[2]["payload"])

    def test_daemon_error_mapping(self) -> None:
        def handler(req: dict[str, Any]) -> dict[str, Any]:
            return {"reqId": req["reqId"], "ok": False, "error": {"code": "WORKSPACE_NOT_FOUND", "message": "missing"}}

        daemon = MockDaemon(handler)
        self.addCleanup(daemon.close)
        sb = Sandbox(endpoint=daemon.endpoint, workspace="/tmp/ws")
        with self.assertRaises(SandboxError) as ctx:
            sb.run("echo hi")
        self.assertEqual(ctx.exception.code, "WORKSPACE_NOT_FOUND")
        self.assertEqual(ctx.exception.message, "missing")
        self.assertEqual(ctx.exception.request_id, daemon.requests[0]["reqId"])
        self.assertIsNone(sb.id)

    def test_connection_error(self) -> None:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        sb = Sandbox(endpoint=f"tcp://127.0.0.1:{port}", workspace="/tmp/ws")
        with self.assertRaises(SandboxError) as ctx:
            sb.run("echo hi")
        self.assertEqual(ctx.exception.code, "CONNECTION_ERROR")

    def test_request_timeout(self) -> None:
        def handler(req: dict[str, Any]) -> dict[str, Any]:
            time.sleep(0.3)
            return ok(req, {"sandboxId": "sb-slow"})

        daemon = MockDaemon(handler)
        self.addCleanup(daemon.close)
        sb = Sandbox(endpoint=daemon.endpoint, workspace="/tmp/ws", request_timeout_ms=100)
        with self.assertRaises(SandboxError) as ctx:
            sb.run("echo hi")
        self.assertEqual(ctx.exception.code, "TIMEOUT")
        self.assertIsNone(sb.id)

    def test_context_manager_kills_on_exit(self) -> None:
        def handler(req: dict[str, Any]) -> dict[str, Any]:
            if req["op"] == "RUN":
                return ok(req, {"sandboxId": "sb-ctx"})
            if req["op"] == "KILL":
                return ok(req, {"sandboxId": "sb-ctx", "killed": True})
            raise AssertionError(req["op"])

        daemon = MockDaemon(handler)
        self.addCleanup(daemon.close)
        with Sandbox(endpoint=daemon.endpoint, workspace="/tmp/ws") as sb:
            sb.run("echo hi")
            self.assertEqual(sb.id, "sb-ctx")
        self.assertIsNone(sb.id)
        self.assertEqual([r["op"] for r in daemon.requests], ["RUN", "KILL"])

    def test_run_forwards_volumes_secrets_network_allow(self) -> None:
        def handler(req: dict[str, Any]) -> dict[str, Any]:
            op = req["op"]
            payload = req.get("payload") or {}
            if op == "RUN":
                return ok(req, {"sandboxId": "sb-vol", "stdout": "", "stderr": "", "exitCode": 0, "fileDiffs": []})
            if op == "KILL":
                return ok(req, {"sandboxId": payload["sandboxId"], "killed": True})
            raise AssertionError(f"unexpected op {op}")

        daemon = MockDaemon(handler)
        self.addCleanup(daemon.close)
        sb = Sandbox(endpoint=daemon.endpoint, workspace="/tmp/ws", runtime="bash")
        sb.run(
            "echo hi",
            volumes=[{"hostPath": "/host/dir", "sandboxPath": "vol", "readOnly": False}],
            secrets=["API_KEY"],
            network_allow=["example.com:443"],
        )
        payload = daemon.requests[0]["payload"]
        self.assertEqual(payload["volumes"], [{"hostPath": "/host/dir", "sandboxPath": "vol", "readOnly": False}])
        self.assertEqual(payload["secrets"], ["API_KEY"])
        self.assertEqual(payload["networkAllow"], ["example.com:443"])
        sb.kill()

    def test_run_stream_accumulates_and_callbacks(self) -> None:
        # Inline streaming mock: sends stdout, stderr, stdout, then done.
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        port = server.getsockname()[1]
        captured: list[dict[str, Any]] = []

        def serve() -> None:
            conn, _ = server.accept()
            with conn:
                conn.settimeout(2)
                length = struct.unpack(">I", _recv_exact(conn, 4))[0]
                request = json.loads(_recv_exact(conn, length).decode("utf-8"))
                captured.append(request)
                payload = request["payload"]
                self.assertEqual(payload["volumes"], [{"hostPath": "/h", "sandboxPath": "v"}])
                self.assertEqual(payload["secrets"], ["S"])
                self.assertEqual(payload["networkAllow"], ["h:80"])
                req_id = request["reqId"]

                def send(obj: dict[str, Any]) -> None:
                    body = json.dumps({"reqId": req_id, "ok": True, "payload": obj}).encode("utf-8")
                    conn.sendall(struct.pack(">I", len(body)) + body)

                send({"type": "stdout", "data": "out1"})
                send({"type": "stderr", "data": "err1"})
                send({"type": "stdout", "data": "out2"})
                send({
                    "type": "done",
                    "sandboxId": "sb-stream",
                    "exitCode": 0,
                    "durationMs": 5,
                    "timedOut": False,
                    "truncated": False,
                    "warmHit": True,
                    "warnings": [],
                    "fileDiffs": [],
                })

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.close(), thread.join(timeout=2)))

        sb = Sandbox(endpoint=f"tcp://127.0.0.1:{port}", workspace="/tmp/ws", runtime="bash")
        stdout_chunks: list[str] = []
        stderr_chunks: list[str] = []
        result = sb.run_stream(
            "echo hi",
            volumes=[{"hostPath": "/h", "sandboxPath": "v"}],
            secrets=["S"],
            network_allow=["h:80"],
            on_stdout=stdout_chunks.append,
            on_stderr=stderr_chunks.append,
        )
        thread.join(timeout=2)
        self.assertEqual(result.stdout, "out1out2")
        self.assertEqual(result.stderr, "err1")
        self.assertEqual(stdout_chunks, ["out1", "out2"])
        self.assertEqual(stderr_chunks, ["err1"])
        self.assertEqual(result.sandbox_id, "sb-stream")
        self.assertTrue(result.warm_hit)

    def test_windows_path_mapping(self) -> None:
        self.assertEqual(normalize_workspace(r"D:\new project", "auto", platform="win32"), "/mnt/d/new project")
        self.assertEqual(normalize_workspace(r"d:\a\b\c.txt", "windows", platform="win32"), "/mnt/d/a/b/c.txt")
        self.assertEqual(normalize_workspace(r"\\wsl.localhost\Ubuntu\home\yash\proj", "windows", platform="win32"), "/home/yash/proj")
        self.assertEqual(normalize_workspace(r"\\wsl$\Ubuntu\srv\app", "auto", platform="win32"), "/srv/app")
        self.assertEqual(normalize_workspace("/tmp/ws", "auto", platform="win32"), "/tmp/ws")
        self.assertEqual(normalize_workspace("/tmp/ws", "posix", platform="win32"), "/tmp/ws")
        self.assertEqual(map_host_path(r"D:\data", "auto", platform="win32"), "/mnt/d/data")
        self.assertEqual(map_host_path("/already/posix", "auto", platform="win32"), "/already/posix")
        self.assertEqual(map_host_path(r"D:\data", "posix", platform="win32"), r"D:\data")
        self.assertEqual(map_host_path(r"D:\data", "auto", platform="linux"), r"D:\data")
        with self.assertRaises(SandboxError):
            normalize_workspace("", "auto")
        with self.assertRaises(SandboxError):
            normalize_workspace("/tmp/ws", "bogus")

    def test_endpoint_parsing(self) -> None:
        unix = parse_endpoint("unix:///tmp/sandbox.sock")
        self.assertEqual((unix.kind, unix.path), ("unix", "/tmp/sandbox.sock"))
        tcp = parse_endpoint("tcp://127.0.0.1:7522")
        self.assertEqual((tcp.kind, tcp.host, tcp.port), ("tcp", "127.0.0.1", 7522))
        short = parse_endpoint("127.0.0.1:9000")
        self.assertEqual((short.kind, short.host, short.port), ("tcp", "127.0.0.1", 9000))
        for bad in ("bogus", "tcp://127.0.0.1", "unix://"):
            with self.assertRaises(SandboxError) as ctx:
                parse_endpoint(bad)
            self.assertEqual(ctx.exception.code, "INVALID_REQUEST")


if __name__ == "__main__":
    unittest.main()
