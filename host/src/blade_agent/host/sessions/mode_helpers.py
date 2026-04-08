"""Helpers for planning mode compatibility."""

from __future__ import annotations

_PLANNING_MODE = "planning"


def _mode_from_entry(entry: dict) -> tuple[str | None, str | None]:
    data = entry.get("data")
    if not isinstance(data, dict):
        return None, None
    previous = data.get("from")
    target = data.get("to")
    return (
        str(previous) if previous not in (None, "") else None,
        str(target) if target not in (None, "") else None,
    )


def is_planning_enter(entry: dict) -> bool:
    kind = entry.get("kind")
    if kind == "planning_enter":
        return True
    if kind != "mode_change":
        return False
    _, target = _mode_from_entry(entry)
    return target == _PLANNING_MODE


def is_planning_exit(entry: dict) -> bool:
    kind = entry.get("kind")
    if kind == "planning_exit":
        return True
    if kind != "mode_change":
        return False
    previous, _ = _mode_from_entry(entry)
    return previous == _PLANNING_MODE
