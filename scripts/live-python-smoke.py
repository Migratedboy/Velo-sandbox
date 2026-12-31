#!/usr/bin/env python3
"""Live smoke test for the Python SDK against a running sandboxd daemon."""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "sdk" / "python" / "src"))

from sandbox_engine import Sandbox, SandboxError  # noqa: E402


def main() -> None:
    endpoint = os.environ.get("SB_ENDPOINT", "tcp://127.0.0.1:7522")
    token = os.environ.get("SB_TOKEN", "testtoken")
    workspace = os.environ.get("SB_WORKSPACE", "/tmp/sb-ws")
    base = {
        "endpoint": endpoint,
        "token": token,
        "workspace": workspace,
        "runtime": "python",
        "path_style": "posix",
    }
    host = Path(workspace)

    sb = Sandbox(**base)
    try:
        r1 = sb.run(
            "from pathlib import Path\n"
            "Path('py-out.txt').write_text('from-python\\n')\n"
            "print('hello-from-python')\n"
        )
        assert r1.exit_code == 0, f"exit {r1.exit_code}: {r1.stderr}"
        assert r1.stdout.strip() == "hello-from-python", repr(r1.stdout)
        diff = next((f for f in r1.file_diffs if f.path == "py-out.txt"), None)
        assert diff is not None, r1.file_diffs
        assert diff.change == "added" and diff.content == "from-python\n", diff
        print(f"python run: sandbox={r1.sandbox_id} duration_ms={r1.duration_ms:.2f} warm_hit={r1.warm_hit}")

        time.sleep(0.4)
        r2 = sb.run(
            "from pathlib import Path\n"
            "print('second:' + Path('py-out.txt').read_text().strip())\n"
        )
        assert r2.exit_code == 0, f"exit {r2.exit_code}: {r2.stderr}"
        assert r2.stdout.strip() == "second:from-python", repr(r2.stdout)
        assert r2.sandbox_id == r1.sandbox_id, (r1.sandbox_id, r2.sandbox_id)
        print(f"python warm: duration_ms={r2.duration_ms:.2f} warm_hit={r2.warm_hit}")

        d = sb.diff()
        assert any(f.path == "py-out.txt" and f.change == "added" for f in d.files), d.files

        committed = sb.commit()
        assert any(f.path == "py-out.txt" for f in committed.files), committed.files
        assert sb.id is None
        assert host.joinpath("py-out.txt").read_text() == "from-python\n"

        try:
            sb.diff()
        except SandboxError as exc:
            assert exc.code == "INVALID_REQUEST", exc
        else:
            raise AssertionError("diff after commit must fail")

        sb.kill()  # no-op after commit

        sb2 = Sandbox(**base)
        r3 = sb2.run("from pathlib import Path\nPath('py-discard.txt').write_text('gone')\n")
        assert r3.exit_code == 0, r3.stderr
        sb2.kill()
        assert sb2.id is None
        assert not host.joinpath("py-discard.txt").exists()
        sb2.kill()

        with Sandbox(**base) as sb3:
            r4 = sb3.run("from pathlib import Path\nPath('py-ctx.txt').write_text('ctx')\n")
            assert r4.exit_code == 0, r4.stderr
        assert not host.joinpath("py-ctx.txt").exists()
    finally:
        try:
            sb.kill()
        except Exception:
            pass

    print("LIVE_PYTHON_SMOKE_OK")


if __name__ == "__main__":
    main()
