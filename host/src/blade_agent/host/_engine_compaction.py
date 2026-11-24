"""Compaction policy retained by host services."""
from __future__ import annotations

from .sessions import SessionInfo


def resolve_compaction_ratio(
    run_override: float | None,
    session_info: SessionInfo | None,
    global_ratio: float,
) -> float:
    if run_override is not None:
        return run_override
    session_ratio = getattr(session_info, "compaction_ratio", None)
    if session_ratio is not None:
        return session_ratio
    return global_ratio
