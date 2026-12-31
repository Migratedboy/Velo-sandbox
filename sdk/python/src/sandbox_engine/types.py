from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Optional


@dataclass
class FileDiff:
    path: str
    change: str
    size: Optional[int] = None
    content: Optional[str] = None
    content_omitted: bool = False
    kind: str = "file"
    mode: Optional[str] = None
    target: Optional[str] = None
    content_base64: Optional[str] = None

    @classmethod
    def from_wire(cls, data: dict[str, Any]) -> "FileDiff":
        size = data.get("size")
        content = data.get("content")
        mode = data.get("mode")
        target = data.get("target")
        content_base64 = data.get("contentBase64")
        return cls(
            path=str(data.get("path", "")),
            change=str(data.get("change", "")),
            size=int(size) if size is not None else None,
            content=str(content) if content is not None else None,
            content_omitted=bool(data.get("contentOmitted", False)),
            kind=str(data.get("kind") or "file"),
            mode=str(mode) if mode is not None else None,
            target=str(target) if target is not None else None,
            content_base64=str(content_base64) if content_base64 is not None else None,
        )


@dataclass
class RunResult:
    sandbox_id: str
    stdout: str = ""
    stderr: str = ""
    exit_code: int = 0
    duration_ms: float = 0.0
    timed_out: bool = False
    truncated: bool = False
    warm_hit: bool = False
    warnings: list[str] = field(default_factory=list)
    file_diffs: list[FileDiff] = field(default_factory=list)

    @classmethod
    def from_wire(cls, data: dict[str, Any]) -> "RunResult":
        raw_diffs = data.get("fileDiffs") or []
        raw_warnings = data.get("warnings") or []
        return cls(
            sandbox_id=str(data["sandboxId"]),
            stdout=str(data.get("stdout") or ""),
            stderr=str(data.get("stderr") or ""),
            exit_code=int(data.get("exitCode") or 0),
            duration_ms=float(data.get("durationMs") or 0.0),
            timed_out=bool(data.get("timedOut", False)),
            truncated=bool(data.get("truncated", False)),
            warm_hit=bool(data.get("warmHit", False)),
            warnings=[str(item) for item in raw_warnings],
            file_diffs=[FileDiff.from_wire(item) for item in raw_diffs if isinstance(item, dict)],
        )


@dataclass
class DiffResult:
    sandbox_id: str
    files: list[FileDiff] = field(default_factory=list)

    @classmethod
    def from_wire(cls, data: dict[str, Any]) -> "DiffResult":
        raw_files = data.get("files") or []
        return cls(
            sandbox_id=str(data["sandboxId"]),
            files=[FileDiff.from_wire(item) for item in raw_files if isinstance(item, dict)],
        )
