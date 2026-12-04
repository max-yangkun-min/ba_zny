"""Runtime access host helpers for session preview URLs."""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from dataclasses import asdict
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class SessionAccessHost:
    scheme: str
    host: str
    port: int | None = None

    @property
    def origin(self) -> str:
        suffix = f":{self.port}" if self.port is not None else ""
        return f"{self.scheme}://{self.host}{suffix}"


class SessionAccessHostStore:
    """Session-scoped runtime access hosts, refreshed by socket connections."""

    def __init__(self, workspace: Path) -> None:
        self._root = workspace / ".resource-meta"

    def _path(self, session_id: str) -> Path:
        if not session_id or session_id in {".", ".."} or "/" in session_id or "\\" in session_id:
            raise ValueError("Invalid session ID")
        return self._root / session_id / "access-host.json"

    def set(self, session_id: str, access_host: SessionAccessHost) -> None:
        path = self._path(session_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix=".access-host-", dir=path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(asdict(access_host), stream)
            os.replace(temporary, path)
        finally:
            Path(temporary).unlink(missing_ok=True)

    def get(self, session_id: str) -> SessionAccessHost | None:
        try:
            return SessionAccessHost(**json.loads(self._path(session_id).read_text(encoding="utf-8")))
        except (FileNotFoundError, json.JSONDecodeError, TypeError):
            return None

    def clear(self, session_id: str) -> None:
        self._path(session_id).unlink(missing_ok=True)
