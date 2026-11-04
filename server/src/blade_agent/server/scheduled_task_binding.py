"""Freeze a task's business capability without retaining its creator chat."""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from blade_agent.host.solutions.identity import (
    SessionSolutionIdentity, session_solution_identity_from_dict, session_solution_identity_to_dict,
)
from blade_agent.host.solutions.session_input import CreateFromSessionSnapshot
from blade_agent.host.solutions.skill_snapshot import copy_session_skill_snapshot


def context_root(engine: Any, task_id: str) -> Path:
    return engine.session_manager.workspace / ".scheduled-tasks" / task_id


def capture_binding(engine: Any, user_id: str, session_id: str, task_id: str) -> tuple[dict[str, Any], str]:
    session = engine.get_session(session_id)
    if session is None or session.user_id != user_id:
        raise ValueError("创建对话不存在或不属于当前用户")
    if "platform:schedule" in (getattr(session, "disable_tools", ()) or ()):
        raise ValueError("当前会话已关闭 BA 定时任务，请使用应用提供的定时安排")
    snapshot = engine.get_session_solution_snapshot(session_id)
    binding: dict[str, Any] = {"biz_role_id": session.biz_role_id}
    if snapshot is not None:
        root = context_root(engine, task_id)
        try:
            root.mkdir(parents=True)
            shutil.copytree(snapshot.solution.source_dir, root / "solution")
            copy_session_skill_snapshot(source_root=snapshot.skill_snapshot_root, target_root=root / "skills")
        except Exception:
            shutil.rmtree(root, ignore_errors=True)
            raise
        binding["identity"] = session_solution_identity_to_dict(snapshot.solution_identity)
    return binding, engine.session_manager.workspace_display_path(session_id)


def execution_binding(engine: Any, task_id: str, binding: dict[str, Any]) -> dict[str, Any]:
    identity_data = binding.get("identity")
    if identity_data is None:
        return {"solution_id": "general_chat"}
    captured = session_solution_identity_from_dict(identity_data)
    # A task executes its copied package, including builtins, without live-source upgrades.
    identity = SessionSolutionIdentity.from_snapshot(captured.solution_id)
    root = context_root(engine, task_id)
    solution = engine._solution_registry.load_snapshot(
        identity.solution_id, root / "solution", solution_ref=identity.source_ref,
        validate_imported_skills=False,
    )
    return {
        "solution_input": CreateFromSessionSnapshot(solution, identity, root / "skills"),
        "biz_role_id": binding.get("biz_role_id"),
    }
