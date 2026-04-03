"""Skill tool and sandbox integration tests.

This file focuses on ``make_skill_tool_tools()`` and the metadata/runtime
contract between SkillRegistry and Sandbox:
- session skill overriding builtin skill
- ``source_root`` / ``sandbox_type`` / ``cache_key`` resolution
- ``install_requirements()`` argument propagation
- per-skill runtime metadata consistency between listing and running
"""

from __future__ import annotations

import json
import shlex
import sys
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.executor.tools import make_skill_tool_tools
from blade_agent.core.sandbox import LocalSandboxProvider, Sandbox
from blade_agent.core.skill_registry import SkillRegistry


def _write_skill(
    skill_dir: Path,
    *,
    sandbox_type: str = "default",
    return_value: str = "ok",
    name: str | None = None,
) -> None:
    skill_dir.mkdir(parents=True, exist_ok=True)
    skill_name = name or skill_dir.name
    (skill_dir / "SKILL.md").write_text(
        f"""---
name: {skill_name}
description: test skill
sandbox:
  type: {sandbox_type}
---

{skill_name}
""",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        f"""
from langchain_core.tools import tool

@tool
def echo() -> dict:
    \"\"\"Echo test value.\"\"\"
    return {{"value": "{return_value}"}}
""".strip()
        + "\n",
        encoding="utf-8",
    )


# ---------------------------------------------------------------------------
# session skill 覆盖 builtin
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_session_skill_takes_precedence_and_reports_runtime_metadata(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace" / "session-1"
    skills_root = tmp_path / "skills"
    session_skills = workspace / ".agent" / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    _write_skill(skills_root / "demo", sandbox_type="default", return_value="builtin")
    _write_skill(session_skills / "demo", sandbox_type="python-data", return_value="session")

    registry = SkillRegistry(skills_root)
    sandbox = Sandbox(LocalSandboxProvider(workspace))
    _, impls = make_skill_tool_tools(registry, skills_root, sandbox)

    listed = json.loads(await impls["ListSkillTools"]({"skill_id": "demo"}, []))
    assert listed["source_root"] == "session"
    assert listed["sandbox_type"] == "python-data"
    assert listed["cache_key"] == "session:demo"
    assert listed["tools"][0]["name"] == "echo"

    run_result = json.loads(
        await impls["RunSkillTool"](
            {"skill_id": "demo", "tool_name": "echo", "args": {}},
            [],
        )
    )
    assert run_result["source_root"] == "session"
    assert run_result["sandbox_type"] == "python-data"
    assert run_result["cache_key"] == "session:demo"
    assert run_result["result"] == {"value": "session"}


# ---------------------------------------------------------------------------
# 只有 builtin skill 时返回 builtin 元数据
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_builtin_only_skill_returns_builtin_metadata(tmp_path: Path) -> None:
    """只有 builtin skill（不在 session 目录中）→ source_root="builtin", cache_key="builtin:*"。"""
    workspace = tmp_path / "workspace" / "session-1"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    _write_skill(skills_root / "analysis", sandbox_type="python-data", return_value="builtin-val")

    registry = SkillRegistry(skills_root)
    sandbox = Sandbox(LocalSandboxProvider(workspace))
    _, impls = make_skill_tool_tools(registry, skills_root, sandbox)

    listed = json.loads(await impls["ListSkillTools"]({"skill_id": "analysis"}, []))
    assert listed["source_root"] == "builtin"
    assert listed["cache_key"] == "builtin:analysis"
    assert listed["sandbox_type"] == "python-data"

    # RunSkillTool 也解析为 builtin 元数据（结果执行在本地测试中会因
    # /opt/blade/skills 路径不存在而报错，但 metadata 仍然正确）
    run_result = json.loads(
        await impls["RunSkillTool"](
            {"skill_id": "analysis", "tool_name": "echo", "args": {}},
            [],
        )
    )
    assert run_result["source_root"] == "builtin"
    assert run_result["cache_key"] == "builtin:analysis"
    assert run_result["sandbox_type"] == "python-data"


@pytest.mark.asyncio
async def test_builtin_skill_with_slash_id_uses_canonical_disk_mapping(tmp_path: Path) -> None:
    """带 / 的 skill_id 应通过 canonical_to_disk() 解析 builtin 目录。"""
    workspace = tmp_path / "workspace" / "session-1"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    skill_id = "builtin/skill-registry"
    _write_skill(
        skills_root / "builtin____skill-registry",
        sandbox_type="python-data",
        return_value="builtin-slash",
        name=skill_id,
    )

    registry = SkillRegistry(skills_root)
    sandbox = Sandbox(LocalSandboxProvider(workspace))
    _, impls = make_skill_tool_tools(registry, skills_root, sandbox)

    listed = json.loads(await impls["ListSkillTools"]({"skill_id": skill_id}, []))
    assert listed["source_root"] == "builtin"
    assert listed["cache_key"] == "builtin:builtin____skill-registry"
    assert listed["sandbox_type"] == "python-data"
    assert listed["tools"][0]["name"] == "echo"


# ---------------------------------------------------------------------------
# builtin 与 session 同名时 cache_key 不串
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_builtin_and_session_skill_have_distinct_cache_keys(tmp_path: Path) -> None:
    """同名 builtin skill 与 session skill 走不同 cache_key。"""
    workspace = tmp_path / "workspace" / "session-1"
    skills_root = tmp_path / "skills"
    session_skills = workspace / ".agent" / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    # builtin 版本
    _write_skill(skills_root / "report", sandbox_type="default", return_value="b")

    registry = SkillRegistry(skills_root)
    sandbox = Sandbox(LocalSandboxProvider(workspace))
    _, impls = make_skill_tool_tools(registry, skills_root, sandbox)

    # 尚无 session skill → 走 builtin
    listed_builtin = json.loads(await impls["ListSkillTools"]({"skill_id": "report"}, []))
    assert listed_builtin["cache_key"] == "builtin:report"
    assert listed_builtin["source_root"] == "builtin"

    # 现在用户在 session 目录创建了同名 skill
    _write_skill(session_skills / "report", sandbox_type="python-data", return_value="s")

    # 重新创建工具（模拟新一轮 chat 的工具注册）
    _, impls2 = make_skill_tool_tools(registry, skills_root, sandbox)

    listed_session = json.loads(await impls2["ListSkillTools"]({"skill_id": "report"}, []))
    assert listed_session["cache_key"] == "session:report"
    assert listed_session["source_root"] == "session"

    # 两者 cache_key 不同
    assert listed_builtin["cache_key"] != listed_session["cache_key"]


# ---------------------------------------------------------------------------
# 不同 sandbox_type 各自独立的 sandbox.execute 调用
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_different_sandbox_types_hit_different_containers(tmp_path: Path) -> None:
    """两个 skill 用不同 sandbox_type 时，sandbox.execute 收到各自的 sandbox_type。"""
    workspace = tmp_path / "workspace" / "session-1"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    _write_skill(skills_root / "skill_a", sandbox_type="default", return_value="a")
    _write_skill(skills_root / "skill_b", sandbox_type="python-data", return_value="b")

    registry = SkillRegistry(skills_root)
    provider = LocalSandboxProvider(workspace)
    sandbox = Sandbox(provider)

    # 收集 execute 调用中的 sandbox_type
    captured_sandbox_types: list[str] = []
    original_execute = sandbox.execute

    async def _tracking_execute(command: str, **kwargs: Any) -> Any:
        captured_sandbox_types.append(kwargs.get("sandbox_type", "default"))
        return await original_execute(command, **kwargs)

    sandbox.execute = _tracking_execute  # type: ignore[method-assign]

    _, impls = make_skill_tool_tools(registry, skills_root, sandbox)

    await impls["RunSkillTool"](
        {"skill_id": "skill_a", "tool_name": "echo", "args": {}}, [],
    )
    await impls["RunSkillTool"](
        {"skill_id": "skill_b", "tool_name": "echo", "args": {}}, [],
    )

    assert "default" in captured_sandbox_types
    assert "python-data" in captured_sandbox_types


# ---------------------------------------------------------------------------
# install_requirements 的 sandbox_type 透传
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_install_requirements_receives_correct_sandbox_type(tmp_path: Path) -> None:
    """sandbox.install_requirements 收到的 sandbox_type 与 skill 声明一致。"""
    workspace = tmp_path / "workspace" / "session-1"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    skill_dir = skills_root / "dataskill"
    _write_skill(skill_dir, sandbox_type="python-data", return_value="data")
    (skill_dir / "requirements.txt").write_text("pandas\n", encoding="utf-8")

    registry = SkillRegistry(skills_root)
    provider = LocalSandboxProvider(workspace)
    sandbox = Sandbox(provider)

    # Mock install_requirements 来捕获参数
    install_calls: list[dict[str, Any]] = []

    async def _mock_install(**kwargs: Any) -> None:
        install_calls.append(kwargs)

    sandbox.install_requirements = _mock_install  # type: ignore[method-assign]

    # Mock supports_deps_install 返回 True
    sandbox.supports_deps_install = lambda: True  # type: ignore[method-assign]

    _, impls = make_skill_tool_tools(registry, skills_root, sandbox)

    # ListSkillTools 触发 install_requirements
    await impls["ListSkillTools"]({"skill_id": "dataskill"}, [])

    assert len(install_calls) >= 1
    call = install_calls[0]
    assert call["sandbox_type"] == "python-data"
    assert call["cache_key"] == "builtin:dataskill"
    assert call["requirements_path"] is not None
    assert "requirements.txt" in call["requirements_path"]


@pytest.mark.asyncio
async def test_run_skill_tool_returns_structured_error_when_progress_install_fails(
    tmp_path: Path,
) -> None:
    """supports_deps_install=True 时，早期依赖安装失败也应返回结构化错误。"""
    workspace = tmp_path / "workspace" / "session-1"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    skill_dir = skills_root / "broken"
    _write_skill(skill_dir, sandbox_type="python-data", return_value="data")
    (skill_dir / "requirements.txt").write_text("not-a-real-package===9999\n", encoding="utf-8")

    registry = SkillRegistry(skills_root)
    provider = LocalSandboxProvider(workspace)
    sandbox = Sandbox(provider)

    async def _mock_install(**kwargs: Any) -> None:
        raise RuntimeError("pip install failed")

    sandbox.supports_deps_install = lambda: True  # type: ignore[method-assign]
    sandbox.install_requirements = _mock_install  # type: ignore[method-assign]

    _, impls = make_skill_tool_tools(registry, skills_root, sandbox)

    result = json.loads(
        await impls["RunSkillTool"](
            {"skill_id": "broken", "tool_name": "echo", "args": {}},
            [],
        )
    )

    assert result["skill_id"] == "broken"
    assert result["tool_name"] == "echo"
    assert result["source_root"] == "builtin"
    assert result["sandbox_type"] == "python-data"
    assert result["cache_key"] == "builtin:broken"
    assert result["result"]["error"] == "pip install failed"


@pytest.mark.asyncio
async def test_local_runner_uses_current_python_interpreter(tmp_path: Path) -> None:
    """本地模式下 runner 应使用当前解释器，而不是硬编码 python3。"""
    workspace = tmp_path / "workspace" / "session-1"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    _write_skill(skills_root / "localrun", sandbox_type="default", return_value="ok")

    registry = SkillRegistry(skills_root)
    provider = LocalSandboxProvider(workspace)
    sandbox = Sandbox(provider)
    sandbox.supports_deps_install = lambda: True  # type: ignore[method-assign]

    captured_commands: list[str] = []

    async def _fake_execute(command: str, **kwargs: Any) -> Any:
        captured_commands.append(command)
        request_arg = shlex.split(command)[-1]
        request_path = workspace / request_arg
        result_path = Path(f"{request_path}.result.json")
        result_path.parent.mkdir(parents=True, exist_ok=True)
        result_path.write_text(
            json.dumps(
                {
                    "status": "ok",
                    "tools": [
                        {
                            "name": "echo",
                            "description": "Echo test value.",
                            "args_schema": {"type": "object", "properties": {}},
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        from blade_agent.core.sandbox.protocol import ExecuteResult

        return ExecuteResult(output="", exit_code=0)

    async def _mock_install(**kwargs: Any) -> None:
        return None

    sandbox.execute = _fake_execute  # type: ignore[method-assign]
    sandbox.install_requirements = _mock_install  # type: ignore[method-assign]

    _, impls = make_skill_tool_tools(registry, skills_root, sandbox)
    listed = json.loads(await impls["ListSkillTools"]({"skill_id": "localrun"}, []))

    assert listed["tools"][0]["name"] == "echo"
    assert captured_commands
    assert captured_commands[0].startswith(f"{shlex.quote(sys.executable)} ")


# ---------------------------------------------------------------------------
# ListSkillTools 和 RunSkillTool 解析一致
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_list_and_run_resolve_same_metadata(tmp_path: Path) -> None:
    """ListSkillTools 和 RunSkillTool 对同一 skill 解析出相同的 runtime 元数据。"""
    workspace = tmp_path / "workspace" / "session-1"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir()

    _write_skill(skills_root / "checker", sandbox_type="gpu", return_value="check")

    registry = SkillRegistry(skills_root)
    sandbox = Sandbox(LocalSandboxProvider(workspace))
    _, impls = make_skill_tool_tools(registry, skills_root, sandbox)

    listed = json.loads(await impls["ListSkillTools"]({"skill_id": "checker"}, []))
    run_result = json.loads(
        await impls["RunSkillTool"](
            {"skill_id": "checker", "tool_name": "echo", "args": {}}, [],
        )
    )

    assert listed["source_root"] == run_result["source_root"]
    assert listed["sandbox_type"] == run_result["sandbox_type"]
    assert listed["cache_key"] == run_result["cache_key"]
