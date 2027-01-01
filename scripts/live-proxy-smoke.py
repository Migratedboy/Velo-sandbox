import os
import shutil
from pathlib import Path

from sandbox_engine import Sandbox

ENDPOINT = os.environ.get("SB_ENDPOINT", "tcp://127.0.0.1:7522")
TOKEN = os.environ.get("SB_TOKEN", "")
WORKSPACE = Path(os.environ.get("SB_WORKSPACE", "/tmp/sb-proxy"))


def setup_workspace() -> None:
    if WORKSPACE.exists():
        shutil.rmtree(WORKSPACE)
    WORKSPACE.mkdir(parents=True)


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


setup_workspace()

with Sandbox(
    workspace=str(WORKSPACE),
    runtime="bash",
    endpoint=ENDPOINT,
    token=TOKEN,
    timeout_ms=60000,
) as sb:
    # HTTPS through CONNECT is allowed for the listed host and port.
    allowed = sb.run(
        "curl -sS -o /dev/null -w '%{http_code}' https://example.com",
        network_allow=["example.com:443"],
        timeout_ms=30000,
    )
    check(
        allowed.exit_code == 0 and allowed.stdout.strip() == "200",
        f"allowed HTTPS failed: exit={allowed.exit_code} stdout={allowed.stdout!r} stderr={allowed.stderr!r}",
    )
    print("[ok] https allowed")

    # Unlisted host is blocked.
    blocked = sb.run(
        "curl -sS -o /dev/null -w '%{http_code}' https://google.com; echo rc=$?",
        network_allow=["example.com:443"],
        timeout_ms=30000,
    )
    check(
        not blocked.stdout.strip().endswith("200") and "rc=0" not in blocked.stdout,
        f"blocked host unexpectedly succeeded: stdout={blocked.stdout!r} stderr={blocked.stderr!r}",
    )
    check(
        "403" in blocked.stderr or "rc=7" in blocked.stdout or "000" in blocked.stdout or "403" in blocked.stdout,
        f"blocked host did not fail as expected: stdout={blocked.stdout!r} stderr={blocked.stderr!r}",
    )
    print("[ok] https blocked")

    # Plain HTTP forwarding through the proxy does not hang.
    plain = sb.run(
        "curl -sS -o /dev/null -w '%{http_code}' http://example.com",
        network_allow=["example.com:80"],
        timeout_ms=30000,
    )
    check(
        plain.exit_code == 0 and plain.stdout.strip() == "200",
        f"plain HTTP failed: exit={plain.exit_code} stdout={plain.stdout!r} stderr={plain.stderr!r}",
    )
    print("[ok] plain http allowed")

    # Port isolation: allowing :80 does not allow :443.
    port_blocked = sb.run(
        "curl -sS -o /dev/null -w '%{http_code}' https://example.com; echo rc=$?",
        network_allow=["example.com:80"],
        timeout_ms=30000,
    )
    check(
        "200" not in port_blocked.stdout and "rc=0" not in port_blocked.stdout,
        f"port isolation failed: stdout={port_blocked.stdout!r} stderr={port_blocked.stderr!r}",
    )
    print("[ok] port isolation")

    # Python urllib uses the lowercase http_proxy variable.
    py_http = sb.run(
        "import urllib.request\nprint(urllib.request.urlopen('http://example.com', timeout=15).status)",
        runtime="python",
        network_allow=["example.com:80"],
        timeout_ms=30000,
    )
    check(
        py_http.exit_code == 0 and py_http.stdout.strip() == "200",
        f"python urllib plain HTTP failed: exit={py_http.exit_code} stdout={py_http.stdout!r} stderr={py_http.stderr!r}",
    )
    print("[ok] lowercase proxy env")

    # Without networkAllow, no proxy env is set and outbound TCP is blocked.
    no_net = sb.run(
        "curl -sS -o /dev/null -w '%{http_code}' https://example.com; echo rc=$?",
        timeout_ms=30000,
    )
    check(
        "200" not in no_net.stdout and "rc=0" not in no_net.stdout,
        f"network without networkAllow unexpectedly succeeded: stdout={no_net.stdout!r} stderr={no_net.stderr!r}",
    )
    print("[ok] default deny")

print("LIVE_PROXY_SMOKE_OK")
