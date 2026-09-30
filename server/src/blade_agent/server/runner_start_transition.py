"""Read-only, server-authored preview for a runner-owned start transition."""
from __future__ import annotations

from typing import Any

from blade_agent.host.sessions.modes import ModeId
from blade_agent.host.orchestrator.whatif_rerun import WhatIfRerunService
from blade_agent.host.orchestrator.start_transition import build_mode_transition


def preview_start_transition(
    engine: Any,
    session_id: str,
    mode_override: str | None = None,
    whatif: dict[str, Any] | None = None,
    *,
    branch_tip: str | None = None,
) -> dict[str, Any]:
    """Return records, never write them or mutate the workspace.

    The authenticated internal endpoint calls this while the Go owner retains
    its session lock. Go checks branch_tip/from_mode before committing; browser
    input supplies only intent, never authoritative records or filesystem paths.
    """
    manager = engine.session_manager
    history = manager.history_store(session_id)
    branch_tip = branch_tip if branch_tip is not None else history.active_branch
    current = ModeId(str(manager.get_mode(session_id, branch_tip=branch_tip)))
    target = ModeId(mode_override) if mode_override else current
    plan_yaml = ""
    summary = ""
    if current != target and current == ModeId.PLANNING:
        plan_path = manager.sandbox_workspace_for_session(session_id) / "PLAN.yaml"
        plan_yaml = plan_path.read_text(encoding="utf-8") if plan_path.exists() else ""
        summary = engine._build_plan_summary(plan_yaml)
    result = build_mode_transition(current, target, plan_yaml=plan_yaml, plan_summary=summary)
    result["branch_tip"] = branch_tip
    if whatif is not None:
        from_step = int(whatif.get("from_step", 0))
        if from_step <= 0:
            raise ValueError("whatif.from_step must be positive")
        known = {entry.get("id") for entry in history.all_entries(materialize_external=False)}
        deprecated = history.deprecated_ids(branch_tip=branch_tip)
        entry_ids = [
            value for value in whatif.get("deprecate_entry_ids", ())
            if isinstance(value, str) and value in known and value not in deprecated
        ]
        if entry_ids:
            result["records"].append({
                "kind": "mark_deprecated", "entry_ids": entry_ids,
                "reason": "whatif_rerun",
            })
        # Directory renames are performed by the same Go owner, after all
        # admission checks. No caller-provided filesystem paths cross the API.
        result["whatif"] = {"from_step": from_step}
    return result


def commit_start_files(
    engine: Any, session_id: str, whatif: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Apply the existing best-effort what-if directory operation after start.

    Go holds the session lock and has recorded run_start. This callback touches
    only workspace files: no history/SQL writes and no recursive lock request.
    """
    if whatif is None:
        return {"changed": False, "renamed_count": 0}
    from_step = int(whatif.get("from_step", 0))
    if from_step <= 0:
        raise ValueError("whatif.from_step must be positive")
    service = WhatIfRerunService(session_manager=engine.session_manager)
    renamed = service._rename_step_dirs_deprecated(session_id, from_step)
    return {"changed": bool(renamed), "renamed_count": len(renamed)}
