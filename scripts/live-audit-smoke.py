#!/usr/bin/env python3
"""Live smoke test for host-conflict detection and audit logging."""
import os, json, subprocess, sys, time
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "sdk", "python", "src"))
from sandbox_engine import Sandbox, SandboxError

endpoint = os.environ.get("SB_ENDPOINT", "tcp://127.0.0.1:7522")
token = os.environ.get("SB_TOKEN", "testtoken")
ws = "/tmp/sb-audit-ws"
os.makedirs(ws, exist_ok=True)
with open(os.path.join(ws, "a.txt"), "w") as f:
    f.write("base\n")

audit = "/tmp/sb-audit.jsonl"
if os.path.exists(audit):
    os.remove(audit)

# conflict path
sb = Sandbox(workspace=ws, runtime="bash", endpoint=endpoint, token=token, timeout_ms=10000)
sb.run("echo hi")
with open(os.path.join(ws, "a.txt"), "w") as f:
    f.write("changed\n")
try:
    sb.commit()
    print("FAIL: commit should have raised CONFLICT")
    sys.exit(1)
except SandboxError as e:
    if e.code != "CONFLICT":
        print("FAIL: expected CONFLICT, got", e.code)
        sys.exit(1)
    print("OK: commit raised CONFLICT")
sb.kill()

# audit log present
time.sleep(0.5)
if not os.path.exists(audit):
    print("FAIL: audit log not created")
    sys.exit(1)
lines = [json.loads(x) for x in open(audit) if x.strip()]
print("audit entries:", len(lines))
print("OK: audit log written")
print("ALL PASS")
