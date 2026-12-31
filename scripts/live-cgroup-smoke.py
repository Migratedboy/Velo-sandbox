import os
import re
import sys

from sandbox_engine import Sandbox

ENDPOINT = os.environ.get("SB_ENDPOINT", "tcp://127.0.0.1:7522")
TOKEN = os.environ.get("SB_TOKEN", "testtoken")
WORKSPACE = os.environ.get("SB_WORKSPACE", "/tmp/sb-ws")

LIMITS_CODE = """
from pathlib import Path
cg = Path("/sys/fs/cgroup" + Path("/proc/self/cgroup").read_text().strip().split(":", 2)[2])
for name in ("cpu.max", "memory.max", "pids.max"):
    print(name, (cg / name).read_text().strip())
"""

CPU_CODE = """
import time
t0 = time.monotonic()
c0 = time.process_time()
x = 0
while time.monotonic() - t0 < 0.6:
    x += 1
print(round(time.process_time() - c0, 3))
"""

MEMORY_CODE = """
from pathlib import Path
cg = Path("/sys/fs/cgroup" + Path("/proc/self/cgroup").read_text().strip().split(":", 2)[2])
print("max", (cg / "memory.max").read_text().strip(), flush=True)
buf = bytearray(96 * 1024 * 1024)
for i in range(0, len(buf), 4096):
    buf[i] = 1
print("allocated", flush=True)
"""

PIDS_CODE = """
import subprocess
procs = []
try:
    for _ in range(80):
        procs.append(subprocess.Popen(["sleep", "5"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
except OSError as exc:
    print("limit_hit", len(procs), type(exc).__name__, flush=True)
else:
    print("limit_not_hit", len(procs), flush=True)
"""


def check_warnings(result, label):
    for warning in result.warnings:
        if "cgroup" in warning:
            raise AssertionError(f"{label}: unexpected cgroup warning: {warning}")


with Sandbox(
    workspace=WORKSPACE,
    runtime="python",
    endpoint=ENDPOINT,
    token=TOKEN,
    max_memory_mib=64,
    max_cpu_cores=0.25,
    timeout_ms=3000,
) as sb:
    limits = sb.run(LIMITS_CODE)
    check_warnings(limits, "limits")
    if limits.exit_code != 0:
        raise AssertionError(f"limits exit {limits.exit_code}: {limits.stderr}")
    lines = [line.strip() for line in limits.stdout.splitlines()]
    expected = ["cpu.max 25000 100000", "memory.max 67108864", "pids.max 64"]
    if lines != expected:
        raise AssertionError(f"limits mismatch: got {lines}, want {expected}")
    print("cgroup_limits", ", ".join(lines))

    cpu = sb.run(CPU_CODE)
    check_warnings(cpu, "cpu")
    if cpu.exit_code != 0 or cpu.timed_out:
        raise AssertionError(f"cpu run failed exit={cpu.exit_code} timedOut={cpu.timed_out}: {cpu.stderr}")
    used = float(cpu.stdout.strip().splitlines()[-1])
    if not 0.01 < used < 0.35:
        raise AssertionError(f"cpu time over 0.6 s wall = {used}s, want throttled (<0.35s)")
    print(f"cgroup_cpu_throttle cpu_seconds={used:.3f} wall_seconds=0.600")

    memory = sb.run(MEMORY_CODE)
    check_warnings(memory, "memory")
    if "max 67108864" not in memory.stdout:
        raise AssertionError(f"memory limit not visible: {memory.stdout!r} {memory.stderr!r}")
    if memory.exit_code == 0 or "allocated" in memory.stdout or memory.timed_out:
        raise AssertionError(
            f"memory OOM not enforced exit={memory.exit_code} timedOut={memory.timed_out} stdout={memory.stdout!r}"
        )
    print(f"cgroup_memory_oom exit_code={memory.exit_code}")

    # Spawned sleep processes can exceed the small memory cap, and 0.25 CPU
    # throttles 63 fork/exec calls past a 3 s timeout.
    pids = sb.run(PIDS_CODE, max_memory_mib=256, max_cpu_cores=1.0, timeout_ms=5000)
    check_warnings(pids, "pids")
    match = re.search(r"limit_hit (\d+)", pids.stdout)
    if pids.exit_code != 0 or not match:
        raise AssertionError(f"pids cap not hit exit={pids.exit_code} stdout={pids.stdout!r} stderr={pids.stderr!r}")
    count = int(match.group(1))
    if count >= 64:
        raise AssertionError(f"pids cap hit at {count}, want < 64")
    print(f"cgroup_pids_cap started={count} limit=64")

print("LIVE_CGROUP_SMOKE_OK")
