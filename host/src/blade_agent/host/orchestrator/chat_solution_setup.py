"""Session setup snapshot helpers for chat orchestration."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

from ..solutions import (
    BizRole,
    SessionSolutionIdentity,
    Solution,
    SolutionRef,
    SolutionRefError,
    compile_template,
    session_solution_identity_from_dict,
    solution_ref_from_dict,
)
from ..solutions.manifest import fallback_removed_layout_type


def build_virtual_solution_from_session_setup_snapshot(
    session_manager: Any,
    session_id: str,
) -> tuple[Solution | None, str | None]:
    snapshot = session_manager.read_session_setup_snapshot(session_id)
    if not isinstance(snapshot, dict):
        return None, None
    prompt_source = snapshot.get("prompt_source")
    if not isinstance(prompt_source, str) or not prompt_source.strip():
        return None, None
    if not bool(snapshot.get("virtual_solution")):
        return None, None
    snapshot_identity = _snapshot_solution_identity(snapshot)
    solution_id = (
        snapshot_identity.solution_id
        if snapshot_identity is not None
        else str(snapshot.get("solution_id") or "prod_agent").strip() or "prod_agent"
    )
    biz_role_id = str(snapshot.get("biz_role_id") or "default").strip() or "default"
    biz_role_name = (
        str(snapshot.get("biz_role_name") or biz_role_id).strip() or biz_role_id
    )
    setup_dir_value = snapshot.get("role_setup_dir")
    setup_dir = Path(setup_dir_value) if isinstance(setup_dir_value, str) else Path(".")
    role = BizRole(
        id=biz_role_id,
        name=biz_role_name,
        setup_dir=setup_dir,
        local_skills=tuple(snapshot.get("local_skills") or ()),
        imported_skills=tuple(snapshot.get("imported_skills") or ()),
        prefill_skills=tuple(snapshot.get("prefill_skills") or ()),
        compiled_template=compile_template(
            prompt_source,
            name=f"session:{session_id}:virtual-setup",
        ),
    )
    solution = Solution(
        manifest_id=solution_id,
        name=solution_id,
        version="prod-agent",
        layout_type="default",
        source_dir=setup_dir,
        compiled_template=role.compiled_template,
        roles=(role,),
        ref=_snapshot_solution_ref(snapshot),
    )
    return solution, biz_role_id


def apply_session_setup_snapshot(
    session_manager: Any,
    session_id: str,
    solution: Solution,
) -> Solution:
    snapshot = session_manager.read_session_setup_snapshot(session_id)
    if not isinstance(snapshot, dict):
        return solution
    snapshot_identity = _snapshot_solution_identity(snapshot)
    if (
        snapshot_identity is None
        or snapshot_identity.solution_id != solution.manifest_id
    ):
        return solution
    snapshot_ref = snapshot_identity.source_ref
    if snapshot_ref is not None and snapshot_ref != solution.ref:
        return solution
    biz_role_id = snapshot.get("biz_role_id")
    prompt_source = snapshot.get("prompt_source")
    if not isinstance(biz_role_id, str) or not isinstance(prompt_source, str):
        return solution
    setup_dir_value = snapshot.get("role_setup_dir")
    setup_dir = (
        Path(setup_dir_value)
        if isinstance(setup_dir_value, str)
        else solution.source_dir
    )
    role = BizRole(
        id=biz_role_id,
        name=str(snapshot.get("biz_role_name") or biz_role_id),
        version=str(snapshot.get("biz_role_version") or ""),
        setup_dir=setup_dir,
        layout_type=fallback_removed_layout_type(snapshot["layout_type"], "session solution snapshot")
        if isinstance(snapshot.get("layout_type"), str)
        else None,
        initial_mode=str(snapshot.get("initial_mode"))
        if isinstance(snapshot.get("initial_mode"), str)
        else None,
        initial_message=(
            str(snapshot.get("initial_message"))
            if isinstance(snapshot.get("initial_message"), str)
            else None
        ),
        local_skills=tuple(snapshot.get("local_skills") or ()),
        imported_skills=tuple(snapshot.get("imported_skills") or ()),
        prefill_skills=tuple(snapshot.get("prefill_skills") or ()),
        compiled_template=compile_template(
            prompt_source,
            name=f"session:{session_id}:setup",
        ),
    )
    return replace(
        solution,
        roles=(role,),
        ref=snapshot_ref or solution.ref,
    )


def _snapshot_solution_ref(snapshot: dict[str, Any]) -> SolutionRef | None:
    identity = _snapshot_solution_identity(snapshot)
    return identity.source_ref if identity is not None else None


def _snapshot_solution_identity(
    snapshot: dict[str, Any],
) -> SessionSolutionIdentity | None:
    raw_identity = snapshot.get("solution_identity")
    if isinstance(raw_identity, dict):
        try:
            return session_solution_identity_from_dict(raw_identity)
        except SolutionRefError:
            return None
    raw_ref = snapshot.get("solution_ref")
    if isinstance(raw_ref, dict):
        try:
            return SessionSolutionIdentity.from_source_ref(
                solution_ref_from_dict(raw_ref)
            )
        except SolutionRefError:
            return None
    snapshot_manifest_id = snapshot.get("snapshot_manifest_id")
    if isinstance(snapshot_manifest_id, str) and snapshot_manifest_id.strip():
        try:
            return SessionSolutionIdentity.from_snapshot(snapshot_manifest_id.strip())
        except SolutionRefError:
            return None
    return None
