"""Helpers for validating background task identifiers."""

from __future__ import annotations

import re
from pathlib import Path

_VALID_BG_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def validate_background_id(bg_id: str) -> str:
    """Reject path-like ids so background task files always stay under their root."""
    normalized = bg_id.strip()
    if not normalized or not _VALID_BG_ID.fullmatch(normalized):
        raise ValueError(f"invalid background task id: {bg_id!r}")
    return normalized


def background_dir(bg_tasks_root: Path, bg_id: str) -> Path:
    return bg_tasks_root / validate_background_id(bg_id)
