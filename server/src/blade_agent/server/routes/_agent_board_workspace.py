"""Shared project-workspace safety checks for sandbox-backed board routes."""

from __future__ import annotations

from pathlib import Path


def is_sandbox_builtin_workspace(path: Path, user_home: Path) -> bool:
    """Return whether a sandbox project root would be hidden by the builtin mount."""
    candidate = path.resolve()
    agents_root = (user_home / ".agents").resolve()
    try:
        candidate.relative_to(agents_root)
    except ValueError:
        return False
    return True
