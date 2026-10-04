from __future__ import annotations

from pathlib import Path
from xml.etree import ElementTree

import pytest

from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.sessions import SessionManager
from blade_agent.host.skills import SkillRegistry, canonical_to_disk
from blade_agent.host.skills.use_service import SkillAmbiguousError, SkillUseService
from tests._helpers import make_skill_disk_path
from tests._helpers.fake_sandbox import fake_runtime_provider
from tests._helpers.history import bind_offline_history


def _write_session_skill(skill_root: Path, skill_id: str, tools_py: str) -> Path:
    skill_dir = skill_root / canonical_to_disk(skill_id)
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {skill_id}\ndescription: 会话技能\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(tools_py, encoding="utf-8")
    return skill_dir


def _make_service(
    builtin_root: Path,
    manager: SessionManager,
    session_id: str,
    user_workspace: Path,
) -> SkillUseService:
    registry = SkillRegistry(registry_url="")
    runtime = LocalExecutionRuntime(
        user_workspace,
        provider=fake_runtime_provider(user_workspace),
        runtime_state_root=manager.runtime_state_dir(session_id),
    )
    return SkillUseService(
        registry,
        runtime,
        session_workspace_resolver=manager.user_workspace,
        session_skill_root_resolver=manager.skill_root,
    )


@pytest.mark.asyncio
async def test_use_skill_reads_session_manager_skill_root(tmp_path: Path) -> None:
    sessions_root = tmp_path / "sessions"
    builtin_root = tmp_path / "builtin"
    builtin_root.mkdir(parents=True, exist_ok=True)

    manager = SessionManager(sessions_root)
    bind_offline_history(manager)
    session_id = "session-skill-root"
    manager.create_session(session_id, "skill root")
    user_workspace = manager.user_workspace(session_id)
    skill_root = manager.skill_root(session_id)
    skill_dir = _write_session_skill(
        skill_root,
        "custom/demo",
        'from langchain_core.tools import tool\n\n'
        '@tool("noop")\n'
        'def noop() -> str:\n'
        '    """Return a fixed value."""\n'
        '    return "ok"\n',
    )
    scripts_dir = skill_dir / "scripts"
    scripts_dir.mkdir()
    (scripts_dir / "build&check.py").write_text("print('ok')\n", encoding="utf-8")
    (skill_dir / ".hidden.py").write_text("hidden\n", encoding="utf-8")
    deep_dir = scripts_dir / "deep"
    deep_dir.mkdir()
    (deep_dir / "inner.py").write_text("deep\n", encoding="utf-8")

    service = _make_service(builtin_root, manager, session_id, user_workspace)

    payload = await service.use_skill(session_id, "custom/demo")

    assert payload["skill_id"] == "custom/demo"
    assert "会话技能" in payload["description"]
    assert "name: custom/demo" in payload["content"]
    assert [tool["name"] for tool in payload["tools"]] == ["noop"]
    tree = ElementTree.fromstring(payload["directory_tree"])
    assert tree.tag == "command_result"
    assert tree.attrib["command"] == f"tree -L 2 {skill_dir}"
    assert "build&check.py" in (tree.text or "")
    assert "SKILL.md" in (tree.text or "")
    assert "deep" in (tree.text or "")
    assert "inner.py" not in (tree.text or "")
    assert ".hidden.py" not in (tree.text or "")

    assert skill_dir == skill_root / make_skill_disk_path("custom", "demo")


@pytest.mark.asyncio
async def test_run_skill_tool_injects_session_local_skill_state_dir(tmp_path: Path) -> None:
    sessions_root = tmp_path / "sessions"
    builtin_root = tmp_path / "builtin"
    builtin_root.mkdir(parents=True, exist_ok=True)

    manager = SessionManager(sessions_root)
    bind_offline_history(manager)
    session_id = "session-skill-state"
    manager.create_session(session_id, "skill state")
    user_workspace = manager.user_workspace(session_id)
    skill_root = manager.skill_root(session_id)
    skill_dir = _write_session_skill(
        skill_root,
        "custom/state",
        'import os\n'
        'from typing import Annotated\n'
        'from langchain_core.tools import InjectedToolArg, tool\n\n'
        '@tool("inspect_state")\n'
        'def inspect_state(\n'
        '    session_dir: Annotated[str, InjectedToolArg],\n'
        '    skill_state_dir: Annotated[str, InjectedToolArg],\n'
        ') -> dict:\n'
        '    """Return cwd/env/injected state paths."""\n'
        '    return {\n'
        '        "cwd": os.getcwd(),\n'
        '        "session_dir": session_dir,\n'
        '        "skill_state_dir": skill_state_dir,\n'
        '        "session_dir_env": os.environ.get("SESSION_DIR"),\n'
        '        "skill_state_dir_env": os.environ.get("SKILL_STATE_DIR"),\n'
        '    }\n',
    )

    service = _make_service(builtin_root, manager, session_id, user_workspace)

    payload = await service.run_skill_tool(session_id, "custom/state", "inspect_state", {})

    expected_state_dir = str(skill_dir)
    assert payload["result"] == {
        "cwd": str(user_workspace),
        "session_dir": str(user_workspace),
        "skill_state_dir": expected_state_dir,
        "session_dir_env": str(user_workspace),
        "skill_state_dir_env": expected_state_dir,
    }


@pytest.mark.asyncio
async def test_skill_use_falls_back_to_compact_skill_name(tmp_path: Path) -> None:
    sessions_root = tmp_path / "sessions"
    builtin_root = tmp_path / "builtin"
    builtin_root.mkdir(parents=True, exist_ok=True)

    manager = SessionManager(sessions_root)
    bind_offline_history(manager)
    session_id = "session-spaced-skill-name"
    manager.create_session(session_id, "spaced skill name")
    user_workspace = manager.user_workspace(session_id)
    skill_root = manager.skill_root(session_id)
    _write_session_skill(
        skill_root,
        "PPT创作",
        'from langchain_core.tools import tool\n\n'
        '@tool("make_title")\n'
        'def make_title(topic: str) -> str:\n'
        '    """Make a slide title."""\n'
        '    return f"{topic} 汇报"\n',
    )

    service = _make_service(builtin_root, manager, session_id, user_workspace)

    use_payload = await service.use_skill(session_id, "PPT 创作")
    assert use_payload["skill_id"] == "PPT创作"
    assert [tool["name"] for tool in use_payload["tools"]] == ["make_title"]

    run_payload = await service.run_skill_tool(
        session_id, "PPT 创作", "make_title", {"topic": "年度经营"}
    )
    assert run_payload["skill_id"] == "PPT创作"
    assert run_payload["result"] == "年度经营 汇报"


@pytest.mark.asyncio
async def test_skill_use_falls_back_to_compact_alias_when_request_has_no_spaces(
    tmp_path: Path,
) -> None:
    sessions_root = tmp_path / "sessions"
    builtin_root = tmp_path / "builtin"
    builtin_root.mkdir(parents=True, exist_ok=True)

    manager = SessionManager(sessions_root)
    bind_offline_history(manager)
    session_id = "session-missing-space-skill-name"
    manager.create_session(session_id, "missing space skill name")
    user_workspace = manager.user_workspace(session_id)
    skill_root = manager.skill_root(session_id)
    _write_session_skill(skill_root, "PPT 创作", "")

    service = _make_service(builtin_root, manager, session_id, user_workspace)

    payload = await service.use_skill(session_id, "PPT创作")

    assert payload["skill_id"] == "PPT 创作"


@pytest.mark.asyncio
async def test_skill_name_compact_fallback_prefers_session_before_registry_exact(
    tmp_path: Path,
) -> None:
    sessions_root = tmp_path / "sessions"
    builtin_root = tmp_path / "builtin"
    builtin_root.mkdir(parents=True, exist_ok=True)
    _write_session_skill(builtin_root, "PPT创作", "")

    manager = SessionManager(sessions_root)
    bind_offline_history(manager)
    session_id = "session-compact-before-registry"
    manager.create_session(session_id, "compact before registry")
    user_workspace = manager.user_workspace(session_id)
    skill_root = manager.skill_root(session_id)
    _write_session_skill(skill_root, "PPT 创作", "")

    service = _make_service(builtin_root, manager, session_id, user_workspace)

    payload = await service.use_skill(session_id, "PPT创作")

    assert payload["skill_id"] == "PPT 创作"


@pytest.mark.asyncio
async def test_skill_name_compact_fallback_supports_default_org_shorthand(
    tmp_path: Path,
) -> None:
    sessions_root = tmp_path / "sessions"
    builtin_root = tmp_path / "builtin"
    builtin_root.mkdir(parents=True, exist_ok=True)
    _write_session_skill(builtin_root, "default/PPT创作", "")

    manager = SessionManager(sessions_root)
    bind_offline_history(manager)
    session_id = "session-default-org-shorthand"
    manager.create_session(session_id, "default org shorthand")
    user_workspace = manager.user_workspace(session_id)

    _write_session_skill(manager.skill_root(session_id), "default/PPT创作", "")
    service = _make_service(builtin_root, manager, session_id, user_workspace)

    payload = await service.use_skill(session_id, "PPT 创作")

    assert payload["skill_id"] == "default/PPT创作"


@pytest.mark.asyncio
async def test_skill_name_compact_fallback_rejects_ambiguous_matches(tmp_path: Path) -> None:
    sessions_root = tmp_path / "sessions"
    builtin_root = tmp_path / "builtin"
    builtin_root.mkdir(parents=True, exist_ok=True)

    manager = SessionManager(sessions_root)
    bind_offline_history(manager)
    session_id = "session-ambiguous-spaced-skill-name"
    manager.create_session(session_id, "ambiguous spaced skill name")
    user_workspace = manager.user_workspace(session_id)
    skill_root = manager.skill_root(session_id)
    _write_session_skill(skill_root, "PPT创作", "")
    _write_session_skill(skill_root, "PPT 创作", "")

    service = _make_service(builtin_root, manager, session_id, user_workspace)

    with pytest.raises(SkillAmbiguousError) as exc:
        await service.use_skill(session_id, "PPT  创作")

    assert {item["skill_id"] for item in exc.value.candidates} == {"PPT 创作", "PPT创作"}
