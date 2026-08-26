"""Helpers for parsing the persisted default runtime selection."""

from __future__ import annotations


def parse_native_runtime_selection(value: str | None) -> tuple[str, str] | None:
    """Return ``(daemon_id, runtime_id)`` for a native selection value."""
    if not value or not value.startswith("native:"):
        return None
    _, daemon_id, runtime_id = (
        value.split(":", 2) if value.count(":") == 2 else ("", "", "")
    )
    daemon_id = daemon_id.strip()
    runtime_id = runtime_id.strip()
    if not daemon_id or not runtime_id:
        return None
    return daemon_id, runtime_id
