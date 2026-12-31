import os
import sys

from sandbox_engine import Sandbox, SandboxError

ENDPOINT = os.environ.get("SB_ENDPOINT", "tcp://127.0.0.1:7522")
TOKEN = os.environ.get("SB_TOKEN", "testtoken")
WORKSPACE = os.environ.get("SB_WORKSPACE", "/tmp/sb-ws")

CHECK_CODE = """
set +e
if grep -q SSH_SECRET /home/yash/.ssh/canary 2>/dev/null; then echo ssh_leaked; else echo ssh_masked; fi
if grep -q NETRC_SECRET /home/yash/.netrc 2>/dev/null; then echo netrc_leaked; else echo netrc_masked; fi
if grep -q OUTSIDE_OK /home/yash/outside.env 2>/dev/null; then echo outside_readable; else echo outside_hidden; fi
"""

fail_closed = "--fail-closed" in sys.argv
with Sandbox(
    workspace=WORKSPACE,
    runtime="bash",
    endpoint=ENDPOINT,
    token=TOKEN,
    max_memory_mib=128,
    max_cpu_cores=1.0,
    timeout_ms=5000,
) as sb:
    if fail_closed:
        try:
            sb.run("echo should-not-run")
        except SandboxError as exc:
            if exc.code != "SANDBOX_SETUP" or "Landlock" not in exc.message:
                raise AssertionError(f"unexpected error: {exc.code}: {exc.message}") from exc
            print(f"fail_closed code={exc.code} message={exc.message}")
            print("LIVE_DEGRADED_FAIL_CLOSED_OK")
            sys.exit(0)
        raise AssertionError("run succeeded without Landlock and without --allow-degraded-fs")

    result = sb.run(CHECK_CODE)
    if result.exit_code != 0:
        raise AssertionError(f"exit {result.exit_code}: {result.stderr!r}")
    lines = [line.strip() for line in result.stdout.splitlines()]
    expected = ["ssh_masked", "netrc_masked", "outside_readable"]
    if lines != expected:
        raise AssertionError(f"degraded check mismatch: got {lines}, want {expected}")
    if not any("degraded filesystem isolation enabled" in w for w in result.warnings):
        raise AssertionError(f"missing degraded warning: {result.warnings}")
    if any("landlock:" in w.lower() or "Landlock LSM is not available" in w for w in result.warnings):
        raise AssertionError(f"unexpected Landlock setup warning: {result.warnings}")
    print("degraded_masks", ", ".join(lines))
    print(f"degraded_warnings={len(result.warnings)}")
    print("LIVE_DEGRADED_SMOKE_OK")
