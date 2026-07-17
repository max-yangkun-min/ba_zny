"""Synchronize session-local Skills into a remote daemon workspace."""

from __future__ import annotations

import base64
import stat
from pathlib import Path
from typing import Any


def collect_session_skill_files(workspace: str | Path) -> list[dict[str, Any]]:
    skill_root = Path(workspace) / ".agents" / "skills"
    if not skill_root.is_dir():
        return []

    files: list[dict[str, Any]] = []
    for path in sorted(skill_root.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        relative = path.relative_to(skill_root).as_posix()
        files.append(
            {
                "path": f".agents/skills/{relative}",
                "content_base64": base64.b64encode(path.read_bytes()).decode("ascii"),
                "mode": stat.S_IMODE(path.stat().st_mode),
            }
        )
    from .skills import legacy_mcp_adapter

    adapter_file = legacy_mcp_adapter.__file__
    if adapter_file:
        adapter_path = Path(adapter_file)
        files.append(
            {
                "path": ".agent/runner/legacy_skill_mcp.py",
                "content_base64": base64.b64encode(adapter_path.read_bytes()).decode(
                    "ascii"
                ),
                "mode": 0o555,
            }
        )
    return files


async def sync_session_skills_to_daemon(
    *,
    daemon_registry: Any,
    daemon_id: str,
    session_id: str,
    workspace: str | Path,
) -> int:
    files = collect_session_skill_files(workspace)
    if not files:
        return 0
    response = await daemon_registry.send_request(
        daemon_id,
        "sync_session_files",
        {"session_id": session_id, "files": files},
        timeout=60,
    )
    if not response.get("ok"):
        error = response.get("error") or "daemon 同步会话 Skill 失败"
        raise RuntimeError(str(error))
    return len(files)
