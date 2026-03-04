"""File-based event logger for debugging.

Writes all events to logs/events.log with timestamps and payloads.
Enable by setting AGENT_EVENT_LOG=1.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from blade_agent.core.events import Event


class EventFileLogger:
    """Append every event to a log file for offline analysis."""

    def __init__(self, path: Path | None = None) -> None:
        self._path = path or Path("logs/events.log")
        self._path.parent.mkdir(parents=True, exist_ok=True)
        # Truncate at start of session
        self._path.write_text("")
        self._start = time.monotonic()

    def on_event(self, event: Event) -> None:
        elapsed = time.monotonic() - self._start
        payload = _compact(event.payload)
        line = f"[{elapsed:8.3f}s] {event.type:<30s} {payload}\n"
        with self._path.open("a", encoding="utf-8") as f:
            f.write(line)


class MultiEventHandler:
    """Fan-out: dispatch each event to multiple handlers."""

    def __init__(self, *handlers: Any) -> None:
        self._handlers = handlers

    def on_event(self, event: Event) -> None:
        for h in self._handlers:
            h.on_event(event)


def _compact(d: dict[str, Any]) -> str:
    """One-line JSON with long values truncated."""
    out: dict[str, Any] = {}
    for k, v in d.items():
        if isinstance(v, str) and len(v) > 120:
            out[k] = v[:120] + "..."
        else:
            out[k] = v
    return json.dumps(out, ensure_ascii=False)
