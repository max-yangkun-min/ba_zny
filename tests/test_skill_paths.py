from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.sessions import SessionManager
from blade_agent.host.skills import SkillRegistry, canonical_to_disk
from blade_agent.host.skills.source_paths import resolve_skill_source_paths
from blade_agent.host.tool_host import FileToolProvider, SkillToolProvider
from tests._helpers import make_skill_disk_path


def _context(session_id: str, cwd: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(cwd),
        event_handler=None,
    )


def _write_session_skill(skill_root: Path, skill_id: str, tools_py: str) -> Path:
    skill_dir = skill_root / canonical_to_disk(skill_id)
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {skill_id}\ndescription: 会话技能\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(tools_py, encoding="utf-8")
    return skill_dir


@pytest.mark.asyncio
async def test_get_skill_content_and_read_use_session_manager_skill_root(tmp_path: Path) -> None:
    sessions_root = tmp_path / "sessions"
    builtin_root = tmp_path / "builtin"
    builtin_root.mkdir(parents=True, exist_ok=True)

    manager = SessionManager(sessions_root)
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

    registry = SkillRegistry(builtin_root, registry_url="")
    runtime = LocalExecutionRuntime(user_workspace)
    skill_provider = SkillToolProvider(
        registry,
        runtime,
        session_workspace_resolver=manager.user_workspace,
        session_skill_root_resolver=manager.skill_root,
    )

    outside_cwd = tmp_path / "outside"
    outside_cwd.mkdir(parents=True, exist_ok=True)

    result = await skill_provider.call_tool(
        "GetSkillContent",
        {"skill_id": "custom/demo"},
        context=_context(session_id, outside_cwd),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    assert payload["skill_id"] == "custom/demo"
    assert "会话技能" in payload["description"]
    assert "name: custom/demo" in payload["content"]

    file_provider = FileToolProvider(LocalExecutionRuntime(user_workspace), sandbox_enabled=True)
    read_result = await file_provider.call_tool(
        "Read",
        {"file_path": "/workspace/.agent/skills/custom/demo/SKILL.md"},
        context=_context(session_id, user_workspace),
    )

    assert read_result.is_error is False
    assert "name: custom/demo" in read_result.output
    assert skill_dir == skill_root / make_skill_disk_path("custom", "demo")


@pytest.mark.asyncio
async def test_run_skill_tool_injects_session_local_skill_state_dir(tmp_path: Path) -> None:
    sessions_root = tmp_path / "sessions"
    builtin_root = tmp_path / "builtin"
    builtin_root.mkdir(parents=True, exist_ok=True)

    manager = SessionManager(sessions_root)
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

    registry = SkillRegistry(builtin_root, registry_url="")
    runtime = LocalExecutionRuntime(user_workspace)
    skill_provider = SkillToolProvider(
        registry,
        runtime,
        session_workspace_resolver=manager.user_workspace,
        session_skill_root_resolver=manager.skill_root,
    )

    nested_cwd = user_workspace / "nested" / "cwd"
    nested_cwd.mkdir(parents=True, exist_ok=True)

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "custom/state", "tool_name": "inspect_state", "args": {}},
        context=_context(session_id, nested_cwd),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    expected_state_dir = str(skill_dir)
    assert payload["result"] == {
        "cwd": str(user_workspace),
        "session_dir": str(user_workspace),
        "skill_state_dir": expected_state_dir,
        "session_dir_env": str(user_workspace),
        "skill_state_dir_env": expected_state_dir,
    }


def test_resolve_skill_source_paths_uses_default_when_no_explicit_source(tmp_path: Path) -> None:
    repo_root = tmp_path / "repo"
    default_skills = repo_root / "agent_env" / "skills"
    default_skills.mkdir(parents=True, exist_ok=True)

    config = resolve_skill_source_paths(
        default_relative=Path("agent_env/skills"),
        repo_root=repo_root,
    )

    assert config.source_paths == (default_skills.resolve(),)
    assert config.download_cache_path == default_skills.resolve()


def test_resolve_skill_source_paths_supports_env_multi_and_cli_merge(tmp_path: Path) -> None:
    cli_skills = tmp_path / "cli-skills"
    env_skills_a = tmp_path / "env-skills-a"
    env_skills_b = tmp_path / "env-skills-b"
    for path in (cli_skills, env_skills_a, env_skills_b):
        path.mkdir(parents=True, exist_ok=True)

    env_multi = os.pathsep.join(
        [
            str(env_skills_a),
            str(cli_skills),
        ]
    )
    config = resolve_skill_source_paths(
        cli_paths=[cli_skills],
        env_multi=env_multi,
        env_single=str(env_skills_b),
    )

    assert config.source_paths == (
        cli_skills.resolve(),
        env_skills_a.resolve(),
        env_skills_b.resolve(),
    )
    assert config.download_cache_path == cli_skills.resolve()


def test_resolve_skill_source_paths_supports_env_multi_without_default(tmp_path: Path) -> None:
    env_skills_a = tmp_path / "skills-a"
    env_skills_b = tmp_path / "skills-b"
    for path in (env_skills_a, env_skills_b):
        path.mkdir(parents=True, exist_ok=True)

    config = resolve_skill_source_paths(
        env_multi=os.pathsep.join([str(env_skills_a), str(env_skills_b)]),
        default_relative=Path("agent_env/skills"),
        repo_root=tmp_path / "repo",
    )

    assert config.source_paths == (env_skills_a.resolve(), env_skills_b.resolve())


def test_resolve_skill_source_paths_raises_for_missing_directory(tmp_path: Path) -> None:
    missing = tmp_path / "missing-skills"

    with pytest.raises(RuntimeError, match=str(missing.resolve())):
        resolve_skill_source_paths(cli_paths=[missing])


def test_resolve_skill_source_paths_prefers_explicit_download_cache(tmp_path: Path) -> None:
    repo_root = tmp_path / "repo"
    skill_source = repo_root / "skills"
    skill_source.mkdir(parents=True, exist_ok=True)

    config = resolve_skill_source_paths(
        env_single="skills",
        env_download_cache="cache/downloads",
        repo_root=repo_root,
    )

    assert config.source_paths == (skill_source.resolve(),)
    assert config.download_cache_path == (repo_root / "cache" / "downloads").resolve()


def test_resolve_skill_source_paths_chooses_first_writable_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = tmp_path / "skills-first"
    second = tmp_path / "skills-second"
    first.mkdir(parents=True, exist_ok=True)
    second.mkdir(parents=True, exist_ok=True)

    real_access = os.access

    def fake_access(path: str | os.PathLike[str], mode: int) -> bool:
        resolved = Path(path).resolve()
        if mode == os.W_OK and resolved == first.resolve():
            return False
        return real_access(path, mode)

    monkeypatch.setattr(os, "access", fake_access)

    config = resolve_skill_source_paths(cli_paths=[first, second])

    assert config.download_cache_path == second.resolve()
