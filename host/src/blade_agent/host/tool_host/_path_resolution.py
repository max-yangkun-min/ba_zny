"""Shared path resolution helpers for tool providers."""

from __future__ import annotations

import os
from pathlib import Path


_SANDBOX_WORKSPACE_PREFIX = Path("/workspace")


def _resolve_user_path(
    raw: str,
    *,
    user_workspace: str | Path,
    sandbox_enabled: bool = False,
) -> Path:
    """Resolve a tool path and ensure its realpath stays inside user_workspace."""
    workspace = Path(user_workspace)
    candidate = Path(raw)
    if candidate.is_absolute():
        if sandbox_enabled:
            try:
                rel = candidate.relative_to(_SANDBOX_WORKSPACE_PREFIX)
            except ValueError:
                resolved = Path(os.path.realpath(candidate))
            else:
                resolved = Path(os.path.realpath(workspace / rel))
        else:
            resolved = Path(os.path.realpath(candidate))
    else:
        resolved = Path(os.path.realpath(workspace / candidate))

    workspace_resolved = Path(os.path.realpath(workspace))
    try:
        resolved.relative_to(workspace_resolved)
    except ValueError as exc:
        raise ValueError(f"path '{raw}' must stay within user_workspace") from exc
    return resolved
