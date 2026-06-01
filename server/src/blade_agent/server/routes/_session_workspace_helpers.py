from __future__ import annotations

import re
import shutil
from pathlib import Path

from fastapi import HTTPException

WORKSPACE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def normalize_workspace_id(workspace_id: str | None) -> str | None:
    if workspace_id is None:
        return None
    normalized = workspace_id.strip()
    if not normalized:
        return None
    if not WORKSPACE_ID_RE.fullmatch(normalized):
        raise HTTPException(
            422,
            "workspace_id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
        )
    return normalized


def link_session_workspace_to_group(session_workspace: Path, workspace_id: str) -> None:
    sessions_root = session_workspace.parent.parent
    group_root = sessions_root / "group_workspace"
    shared_workspace = group_root / workspace_id
    group_root.mkdir(parents=True, exist_ok=True)
    shared_workspace.mkdir(parents=True, exist_ok=True)

    if session_workspace.is_symlink():
        if session_workspace.resolve() == shared_workspace.resolve():
            return
        session_workspace.unlink()
    elif session_workspace.exists():
        if session_workspace.is_dir():
            shutil.rmtree(session_workspace)
        else:
            session_workspace.unlink()

    session_workspace.symlink_to(shared_workspace, target_is_directory=True)
