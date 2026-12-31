import base64
import os
import shutil
import stat
from pathlib import Path

from sandbox_engine import Sandbox, SandboxError

ENDPOINT = os.environ.get("SB_ENDPOINT", "tcp://127.0.0.1:7522")
TOKEN = os.environ.get("SB_TOKEN", "testtoken")
WORKSPACE = Path(os.environ.get("SB_WORKSPACE", "/tmp/sb-fs"))

BIN_OLD = bytes([0, 255, 1, 0, 2])
BIN_NEW = bytes([0, 255, 2, 3])


def setup_workspace() -> None:
    if WORKSPACE.exists():
        shutil.rmtree(WORKSPACE)
    WORKSPACE.mkdir(parents=True)
    (WORKSPACE / "base.txt").write_text("base\n")
    (WORKSPACE / "delete-me.txt").write_text("delete\n")
    (WORKSPACE / "bin.dat").write_bytes(BIN_OLD)
    (WORKSPACE / "script.sh").write_text("echo hi\n")
    os.chmod(WORKSPACE / "script.sh", 0o600)
    (WORKSPACE / "link-to-base").symlink_to("base.txt")
    (WORKSPACE / "file-to-link").write_text("x\n")
    (WORKSPACE / "link-to-file").symlink_to("base.txt")
    (WORKSPACE / "file-to-dir").write_text("old\n")
    (WORKSPACE / "empty-dir").mkdir()
    (WORKSPACE / "old-empty").mkdir()
    (WORKSPACE / "old-dir").mkdir()
    (WORKSPACE / "old-dir" / "inside.txt").write_text("inside\n")
    (WORKSPACE / "dir-to-file").mkdir()
    (WORKSPACE / "dir-to-file" / "inside.txt").write_text("inside\n")
    (WORKSPACE / "opaque").mkdir()
    (WORKSPACE / "opaque" / "old.txt").write_text("old\n")
    (WORKSPACE / "mode-dir").mkdir()
    (WORKSPACE / "mode-dir" / "child.txt").write_text("child\n")


RUN_CODE = r"""
set -eu
printf 'changed\n' > base.txt
rm -f delete-me.txt
printf '\000\377\002\003' > bin.dat
chmod 0755 script.sh
chmod 4755 script.sh
ln -sfn script.sh link-to-base
ln -s base.txt new-link
rm -f file-to-link
ln -s base.txt file-to-link
rm -f link-to-file
printf 'now\n' > link-to-file
rmdir old-empty
rm -rf old-dir
mkdir -p new-empty/nested
chmod 0750 new-empty/nested
rm -rf dir-to-file
printf 'now\n' > dir-to-file
rm -f file-to-dir
mkdir file-to-dir
printf 'child\n' > file-to-dir/child.txt
rm -rf opaque
mkdir opaque
printf 'new\n' > opaque/new.txt
chmod 0700 mode-dir
printf '#!/bin/sh\necho hi\n' > suid.sh
chmod 4755 suid.sh
"""

EXPECTED_PATHS = {
    "base.txt",
    "delete-me.txt",
    "bin.dat",
    "script.sh",
    "link-to-base",
    "new-link",
    "file-to-link",
    "link-to-file",
    "old-empty",
    "old-dir",
    "old-dir/inside.txt",
    "new-empty/nested",
    "dir-to-file",
    "dir-to-file/inside.txt",
    "file-to-dir",
    "file-to-dir/child.txt",
    "opaque/old.txt",
    "opaque/new.txt",
    "mode-dir",
    "suid.sh",
}


def mode_of(path: Path) -> int:
    return stat.S_IMODE(os.lstat(path).st_mode)


setup_workspace()

with Sandbox(
    workspace=str(WORKSPACE),
    runtime="bash",
    endpoint=ENDPOINT,
    token=TOKEN,
    max_memory_mib=128,
    max_cpu_cores=1.0,
    timeout_ms=10000,
) as sb:
    run = sb.run(RUN_CODE)
    if run.exit_code != 0 or run.timed_out:
        raise AssertionError(f"run failed exit={run.exit_code} timedOut={run.timed_out} stderr={run.stderr!r}")
    if any("cgroup" in w or "landlock" in w.lower() for w in run.warnings):
        raise AssertionError(f"unexpected warnings: {run.warnings}")

    diffs = {d.path: d for d in run.file_diffs}
    if set(diffs) != EXPECTED_PATHS:
        missing = sorted(EXPECTED_PATHS - set(diffs))
        extra = sorted(set(diffs) - EXPECTED_PATHS)
        raise AssertionError(f"diff paths mismatch missing={missing} extra={extra}")
    if len(run.file_diffs) != len(EXPECTED_PATHS):
        raise AssertionError(f"duplicate diff paths: {[d.path for d in run.file_diffs]}")

    def expect(rel, change, kind, **fields):
        d = diffs[rel]
        if d.change != change or d.kind != kind:
            raise AssertionError(f"{rel}: change/kind = {d.change}/{d.kind}, want {change}/{kind}")
        for key, want in fields.items():
            got = getattr(d, key)
            if got != want:
                raise AssertionError(f"{rel}: {key} = {got!r}, want {want!r}")

    expect("base.txt", "modified", "file", content="changed\n")
    expect("delete-me.txt", "deleted", "file")
    expect(
        "bin.dat",
        "modified",
        "file",
        content_base64=base64.b64encode(BIN_NEW).decode(),
        content=None,
        content_omitted=False,
        size=len(BIN_NEW),
    )
    expect("script.sh", "modified", "file", mode="0755", content="echo hi\n")
    expect("link-to-base", "modified", "symlink", target="script.sh")
    expect("new-link", "added", "symlink", target="base.txt")
    expect("file-to-link", "modified", "symlink", target="base.txt")
    expect("link-to-file", "modified", "file", content="now\n")
    expect("old-empty", "deleted", "directory")
    expect("old-dir", "deleted", "directory")
    expect("old-dir/inside.txt", "deleted", "file")
    expect("new-empty/nested", "added", "directory", mode="0750")
    expect("dir-to-file", "modified", "file", content="now\n")
    expect("dir-to-file/inside.txt", "deleted", "file")
    expect("file-to-dir", "modified", "directory")
    expect("file-to-dir/child.txt", "added", "file", content="child\n")
    expect("opaque/old.txt", "deleted", "file")
    expect("opaque/new.txt", "added", "file", content="new\n")
    expect("mode-dir", "modified", "directory", mode="0700")
    expect("suid.sh", "added", "file", mode="0755")

    got_diff = sb.diff()
    if set(d.path for d in got_diff.files) != EXPECTED_PATHS:
        raise AssertionError(f"GET_DIFF paths differ: {[d.path for d in got_diff.files]}")

    committed = sb.commit()
    if set(d.path for d in committed.files) != EXPECTED_PATHS:
        raise AssertionError(f"COMMIT paths differ: {[d.path for d in committed.files]}")
    if sb.id is not None:
        raise AssertionError("sandbox id should clear after commit")

if (WORKSPACE / "base.txt").read_text() != "changed\n":
    raise AssertionError("base.txt not committed")
if (WORKSPACE / "bin.dat").read_bytes() != BIN_NEW:
    raise AssertionError("bin.dat not committed")
if mode_of(WORKSPACE / "script.sh") != 0o755:
    raise AssertionError(f"script.sh mode = {oct(mode_of(WORKSPACE / 'script.sh'))}")
if not (WORKSPACE / "new-link").is_symlink() or os.readlink(WORKSPACE / "new-link") != "base.txt":
    raise AssertionError("new-link target mismatch")
if os.readlink(WORKSPACE / "link-to-base") != "script.sh":
    raise AssertionError("link-to-base target mismatch")
if (WORKSPACE / "link-to-file").is_symlink() or (WORKSPACE / "link-to-file").read_text() != "now\n":
    raise AssertionError("link-to-file not replaced by regular file")
if not (WORKSPACE / "file-to-dir").is_dir() or not (WORKSPACE / "file-to-dir" / "child.txt").exists():
    raise AssertionError("file-to-dir not replaced by directory")
if (WORKSPACE / "delete-me.txt").exists() or (WORKSPACE / "old-dir").exists() or (WORKSPACE / "old-empty").exists():
    raise AssertionError("deleted entries remain on host")
if not (WORKSPACE / "new-empty" / "nested").is_dir() or not (WORKSPACE / "empty-dir").is_dir():
    raise AssertionError("empty directories missing")
if mode_of(WORKSPACE / "new-empty" / "nested") != 0o750 or mode_of(WORKSPACE / "mode-dir") != 0o700:
    raise AssertionError("directory mode not committed")
if (WORKSPACE / "opaque" / "old.txt").exists() or (WORKSPACE / "opaque" / "new.txt").read_text() != "new\n":
    raise AssertionError("opaque directory replacement not committed")
if mode_of(WORKSPACE / "suid.sh") != 0o755:
    raise AssertionError(f"special mode bits were not stripped: {oct(mode_of(WORKSPACE / 'suid.sh'))}")
print("LIVE_FS_COMMIT_OK")

# Rollback and binary-size omission check.
with Sandbox(workspace=str(WORKSPACE), runtime="bash", endpoint=ENDPOINT, token=TOKEN, timeout_ms=10000) as sb:
    run = sb.run(
        "set -eu\nprintf 'rollback\\n' > rollback.txt\nln -s base.txt roll-link\n"
        "head -c 307200 /dev/zero > big.bin\n"
    )
    if run.exit_code != 0:
        raise AssertionError(f"rollback run failed: {run.stderr!r}")
    diffs = {d.path: d for d in run.file_diffs}
    if diffs["big.bin"].content_omitted is not True or diffs["big.bin"].content_base64 is not None:
        raise AssertionError(f"large binary should be omitted: {diffs['big.bin']}")
    if diffs["roll-link"].kind != "symlink" or diffs["roll-link"].target != "base.txt":
        raise AssertionError(f"roll-link diff: {diffs['roll-link']}")
if (WORKSPACE / "rollback.txt").exists() or (WORKSPACE / "roll-link").exists() or (WORKSPACE / "big.bin").exists():
    raise AssertionError("discarded writes reached the host")
print("LIVE_FS_ROLLBACK_OK")
print("LIVE_FS_SMOKE_OK")
