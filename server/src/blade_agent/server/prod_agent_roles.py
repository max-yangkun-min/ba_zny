"""Shared builtin role preparation for all user role lists."""

from pathlib import Path
from typing import Any

from blade_agent.host.agent_biz_role.store import AgentBizRoleRecord
from blade_agent.host.worker_roles import prepare_once
from blade_agent.server.deps import get_agent_biz_role_store, get_engine


def sync_builtin_solutions() -> None:
    engine = get_engine()
    payload: list[dict[str, Any]] = []
    for solution in engine.solution_registry.list_all():
        payload.append(
            {
                "solution_id": solution.id,
                "solution_name": solution.name,
                "layout_type": solution.layout_type,
                "initial_mode": solution.initial_mode,
                "role_ids": [role.id for role in solution.roles],
            }
        )
    get_agent_biz_role_store().sync_builtin_solutions(payload)


def prepare_builtin_solutions() -> None:
    """Publish the shared catalog once; keep DB work off the startup event loop."""
    prepare_once(
        workspace_root=get_engine().session_manager.workspace,
        key="builtin-prod-agent-solutions",
        prepare=sync_builtin_solutions,
    )


def _iter_skill_dirs(root: Path) -> list[Path]:
    if not root.is_dir():
        return []
    skill_dirs: list[Path] = []
    for candidate in sorted(
        root.rglob("SKILL.md"), key=lambda item: item.relative_to(root).as_posix()
    ):
        skill_dir = candidate.parent
        if "_common" in skill_dir.relative_to(root).parts:
            continue
        skill_dirs.append(skill_dir)
    return skill_dirs


def _read_builtin_agent_template(setup_dir: Path) -> str:
    prompt_path = setup_dir / "AGENTS.md.j2"
    if prompt_path.is_file():
        return prompt_path.read_text(encoding="utf-8")
    return ""


def _read_builtin_init_script(setup_dir: Path) -> str:
    init_path = setup_dir / "init" / "run.sh"
    if init_path.is_file():
        return init_path.read_text(encoding="utf-8")
    return ""


def _collect_embedded_skills(setup_dir: Path) -> tuple[list[str], dict[str, str]]:
    private_root = setup_dir / "skills"
    skill_ids: list[str] = []
    skill_payload: dict[str, str] = {}
    for skill_dir in _iter_skill_dirs(private_root):
        skill_id = skill_dir.relative_to(private_root).as_posix()
        skill_md = skill_dir / "SKILL.md"
        if not skill_md.is_file():
            continue
        content = skill_md.read_text(encoding="utf-8")
        skill_ids.append(skill_id)
        skill_payload[skill_id] = content
    return skill_ids, skill_payload


def _sync_builtin_prod_agents_for_user(user_id: str) -> int:
    sync_builtin_solutions()
    store = get_agent_biz_role_store()
    engine = get_engine()
    existing = store.list_for_user(user_id)
    existing_keys = {(item.solution_id, item.biz_role_id) for item in existing}
    created = 0
    for solution in engine.solution_registry.list_all():
        roles = solution.roles or ()
        if roles:
            role_specs = [(role.id, role.name, role.setup_dir) for role in roles]
        else:
            role_specs = [("default", "默认角色", solution.source_dir)]
        for biz_role_id, role_name, setup_dir in role_specs:
            key = (solution.id, biz_role_id)
            if key in existing_keys:
                continue
            skill_ids, skills_data_raw = _collect_embedded_skills(setup_dir)
            store.create(
                user_id=user_id,
                name=f"{solution.name}-{role_name}",
                icon="briefcase",
                agent_id=None,
                solution_id=solution.id,
                biz_role_id=biz_role_id,
                agent_template=_read_builtin_agent_template(setup_dir),
                initial_mode=solution.initial_mode,
                skills=skill_ids,
                skills_data={},
                skills_data_raw=skills_data_raw,
                init_script=_read_builtin_init_script(setup_dir),
                layout_type=solution.layout_type,
                preview_urls=[],
                runtime_provider="bladeai",
                visibility="public",
                instructions="",
            )
            existing_keys.add(key)
            created += 1
    return created


def list_user_roles(user_id: str) -> list[AgentBizRoleRecord]:
    """Prepare this user's builtin roles before exposing their role list."""
    _sync_builtin_prod_agents_for_user(user_id)
    return get_agent_biz_role_store().list_for_user(user_id)
