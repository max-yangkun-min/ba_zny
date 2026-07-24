"""Engine helpers for binding a session's primary skill (v2 design).

Extracted from engine.py to keep that file under the 900-line CI limit.
All functions are pure/IO-bounded helpers invoked by Engine.create_session().
"""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .sessions.manager import SessionManager
from .skills import SkillRegistry
from .skills.registry import SkillMeta


def ensure_primary_skill_ready(
    *,
    session_id: str,
    primary_skill_id: str,
    user_workspace: Path,
    session_manager: SessionManager,
    skill_registry: SkillRegistry,
) -> None:
    """Resolve 主 skill 到 session workspace + 把 frontmatter 快照到 .blade/primary-skill.json。

    调用时机：`Engine.create_session()` 内部，在基础 session layout 已建好、
    但还没进入 template-specific init 之前。失败（skill 不存在）会让外层
    rollback 清理半创建的 session 目录。
    """
    del user_workspace
    skills_dir = session_manager.sandbox_skill_root(session_id)
    skills_dir.mkdir(parents=True, exist_ok=True)
    meta = skill_registry.resolve_skill(primary_skill_id, skills_dir)
    if meta is None:
        raise ValueError(f"Primary skill '{primary_skill_id}' not found while syncing")
    snapshot = build_primary_skill_snapshot(meta)
    session_manager.write_primary_skill_snapshot(session_id, snapshot)


def build_primary_skill_snapshot(meta: SkillMeta) -> dict[str, Any]:
    """Serialize SkillMeta into the on-disk snapshot structure.

    Structure aligned with design-v2.md §2.3. Keeping it tuple-free so the
    snapshot round-trips cleanly through JSON.
    """
    return {
        "version": 1,
        "skill_id": meta.skill_id,
        "title": meta.display_name or meta.skill_id,
        "description": meta.description,
        "stages": [
            {
                "id": stage.id,
                "name": stage.name,
                "steps": [{"n": step.n, "label": step.label} for step in stage.steps],
            }
            for stage in meta.stages
        ],
        "parallel_modes": [
            {"id": mode.id, "name": mode.name, "prompt_hint": mode.prompt_hint}
            for mode in meta.parallel_modes
        ],
        "captured_at": datetime.now(timezone.utc).isoformat(),
    }
