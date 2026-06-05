"""Persistent public handles for background tasks."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True, slots=True)
class BackgroundTaskHandle:
    internal_id: str
    handle: str
    description: str
    created_at: float


class BackgroundTaskHandleStore:
    """Map runtime task ids to stable session-local handles such as t1."""

    def __init__(self, root: Path) -> None:
        self._root = root
        self._path = root / "index.json"

    def ensure(
        self,
        internal_id: str,
        *,
        description: str = "",
    ) -> BackgroundTaskHandle:
        data = self._read()
        tasks = self._tasks(data)
        existing = tasks.get(internal_id)
        if isinstance(existing, dict) and isinstance(existing.get("handle"), str):
            if description and not str(existing.get("description") or "").strip():
                existing["description"] = description
                self._write(data)
            return self._entry(internal_id, existing)

        next_number = self._next_number(data, tasks)
        entry = {
            "handle": f"t{next_number}",
            "description": description,
            "created_at": time.time(),
        }
        tasks[internal_id] = entry
        data["next_handle_number"] = next_number + 1
        data["tasks"] = tasks
        self._write(data)
        return self._entry(internal_id, entry)

    def get_by_internal_id(self, internal_id: str) -> BackgroundTaskHandle | None:
        data = self._read()
        entry = self._tasks(data).get(internal_id)
        if not isinstance(entry, dict) or not isinstance(entry.get("handle"), str):
            return None
        return self._entry(internal_id, entry)

    def resolve(self, handle_or_internal_id: str) -> str | None:
        value = handle_or_internal_id.strip()
        if not value:
            return None
        data = self._read()
        tasks = self._tasks(data)
        if value in tasks:
            return value
        for internal_id, entry in tasks.items():
            if isinstance(entry, dict) and entry.get("handle") == value:
                return internal_id
        return None

    def _read(self) -> dict[str, Any]:
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            return {"next_handle_number": 1, "tasks": {}}
        if not isinstance(data, dict):
            return {"next_handle_number": 1, "tasks": {}}
        if not isinstance(data.get("tasks"), dict):
            data["tasks"] = {}
        return data

    def _write(self, data: dict[str, Any]) -> None:
        self._root.mkdir(parents=True, exist_ok=True)
        tmp = self._path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        tmp.replace(self._path)

    @staticmethod
    def _tasks(data: dict[str, Any]) -> dict[str, Any]:
        tasks = data.get("tasks")
        if not isinstance(tasks, dict):
            tasks = {}
            data["tasks"] = tasks
        return tasks

    @staticmethod
    def _next_number(data: dict[str, Any], tasks: dict[str, Any]) -> int:
        raw = data.get("next_handle_number")
        if isinstance(raw, int) and raw > 0:
            return raw
        max_seen = 0
        for entry in tasks.values():
            if not isinstance(entry, dict):
                continue
            handle = entry.get("handle")
            if not isinstance(handle, str) or not handle.startswith("t"):
                continue
            try:
                max_seen = max(max_seen, int(handle[1:]))
            except ValueError:
                continue
        return max_seen + 1

    @staticmethod
    def _entry(internal_id: str, entry: dict[str, Any]) -> BackgroundTaskHandle:
        created_at = entry.get("created_at")
        try:
            created = float(created_at)
        except (TypeError, ValueError):
            created = 0.0
        return BackgroundTaskHandle(
            internal_id=internal_id,
            handle=str(entry.get("handle") or ""),
            description=str(entry.get("description") or ""),
            created_at=created,
        )
