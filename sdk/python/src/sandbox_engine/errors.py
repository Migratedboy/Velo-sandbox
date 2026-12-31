from __future__ import annotations

from typing import Optional


class SandboxError(Exception):
    """An error from the sandbox daemon or the client transport."""

    def __init__(self, code: str, message: str, request_id: Optional[str] = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.request_id = request_id

    def __str__(self) -> str:
        return f"{self.code}: {self.message}"
