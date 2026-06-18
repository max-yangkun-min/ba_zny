"""SkillUseService 错误路径测试。

技能调用已迁移到 Blade CLI（`blade skill use/run` → SkillUseService → SkillKernel），
这里覆盖：技能不存在、技能名歧义、参数错误、工具执行失败、registry token 透传。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.skills.use_service import (
    SkillAmbiguousError,
    SkillArgumentError,
    SkillExecutionError,
    SkillNotFoundError,
    SkillUseService,
)
from tests._helpers import make_skill_disk_path


class FakeSkillRunner:
    def __init__(self, output: ToolResult | None = None) -> None:
        self.output = output or ToolResult(
            output=json.dumps({"ok": True}, ensure_ascii=False)
        )

    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
        env: dict | None = None,
    ) -> ToolResult:
        del skill_dir, tool_name, arguments, injections, env
        return self.output


def _write_skill(skills_dir: Path, dir_name: str | Path, skill_name: str) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {skill_name}\ndescription: 演示技能\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        "from langchain_core.tools import tool\n\n"
        "@tool(\"demo_tool\")\n"
        "def demo_tool(city: str) -> dict:\n"
        "    \"\"\"Return a city payload.\"\"\"\n"
        "    return {\"city\": city}\n",
        encoding="utf-8",
    )


def _service(
    tmp_path: Path,
    registry: SkillRegistry,
    runner: FakeSkillRunner | None = None,
    **kwargs: Any,
) -> SkillUseService:
    return SkillUseService(
        registry,
        runner or FakeSkillRunner(),
        session_workspace_resolver=lambda _sid: tmp_path,
        session_skill_root_resolver=lambda _sid: tmp_path / ".agents" / "skills",
        **kwargs,
    )


@pytest.mark.asyncio
async def test_use_skill_not_found_lists_available_skills(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "skills"
    session_dir = tmp_path / ".agents" / "skills"
    _write_skill(builtin_dir, "builtin-demo", "builtin-demo")
    _write_skill(session_dir, make_skill_disk_path("session", "demo"), "session/demo")
    registry = SkillRegistry(builtin_dir, registry_url="")
    service = _service(tmp_path, registry)

    with pytest.raises(SkillNotFoundError) as exc:
        await service.use_skill("s1", "nonexistent")

    assert exc.value.skill == "nonexistent"
    assert exc.value.available_skills == ["builtin-demo", "session/demo"]


@pytest.mark.asyncio
async def test_use_skill_not_found_without_local_skills(tmp_path: Path) -> None:
    registry_dir = tmp_path / "skills"
    registry_dir.mkdir(parents=True, exist_ok=True)
    registry = SkillRegistry(registry_dir, registry_url="")
    service = _service(tmp_path, registry)

    with pytest.raises(SkillNotFoundError) as exc:
        await service.use_skill("s1", "nonexistent")

    assert exc.value.available_skills == []


@pytest.mark.asyncio
async def test_use_skill_passes_registry_token_to_remote_resolve(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry_dir = tmp_path / "skills"
    registry_dir.mkdir(parents=True, exist_ok=True)
    registry = SkillRegistry(registry_dir, registry_url="https://skills.example")
    service = _service(
        tmp_path,
        registry,
        registry_token_resolver=lambda session_id: f"token-for-{session_id}",
    )
    captured: dict[str, Any] = {}

    def fake_resolve_skill(
        skill_name: str,
        dest_dir: Path,
        *,
        registry_token: str | None = None,
        installed_only: bool = False,
    ):
        captured["skill_name"] = skill_name
        captured["dest_dir"] = dest_dir
        captured["registry_token"] = registry_token
        captured["installed_only"] = installed_only
        return None

    monkeypatch.setattr(registry, "resolve_skill", fake_resolve_skill)
    monkeypatch.setattr(registry, "search", lambda *_args, **_kwargs: [])

    with pytest.raises(SkillNotFoundError):
        await service.use_skill("s1", "user123/private")

    assert captured["skill_name"] == "user123/private"
    assert captured["registry_token"] == "token-for-s1"


@pytest.mark.asyncio
async def test_use_skill_rejects_ambiguous_compact_skill_name(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    session_dir = tmp_path / ".agents" / "skills"
    skills_dir.mkdir(parents=True, exist_ok=True)
    _write_skill(session_dir, "PPT创作", "PPT创作")
    _write_skill(session_dir, "PPT 创作", "PPT 创作")
    registry = SkillRegistry(skills_dir, registry_url="")
    service = _service(tmp_path, registry)

    with pytest.raises(SkillAmbiguousError) as exc:
        await service.use_skill("s1", "PPT  创作")

    assert sorted(c["skill_id"] for c in exc.value.candidates) == ["PPT 创作", "PPT创作"]


@pytest.mark.asyncio
async def test_run_skill_tool_rejects_ambiguous_compact_skill_name(
    tmp_path: Path,
) -> None:
    skills_dir = tmp_path / "skills"
    session_dir = tmp_path / ".agents" / "skills"
    skills_dir.mkdir(parents=True, exist_ok=True)
    _write_skill(session_dir, "PPT创作", "PPT创作")
    _write_skill(session_dir, "PPT 创作", "PPT 创作")
    registry = SkillRegistry(skills_dir, registry_url="")
    service = _service(tmp_path, registry)

    with pytest.raises(SkillAmbiguousError) as exc:
        await service.run_skill_tool("s1", "PPT  创作", "demo_tool", {})

    assert sorted(c["skill_id"] for c in exc.value.candidates) == ["PPT 创作", "PPT创作"]


@pytest.mark.asyncio
async def test_run_skill_tool_not_found_lists_available_skills(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(skills_dir, registry_url="")
    service = _service(tmp_path, registry)

    with pytest.raises(SkillNotFoundError) as exc:
        await service.run_skill_tool("s1", "nonexistent", "demo_tool", {})

    assert exc.value.available_skills == ["demo"]


@pytest.mark.asyncio
async def test_argument_errors_for_blank_inputs(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(skills_dir, registry_url="")
    service = _service(tmp_path, registry)

    with pytest.raises(SkillArgumentError):
        service.search("s1", "   ")
    with pytest.raises(SkillArgumentError):
        await service.use_skill("s1", "   ")
    with pytest.raises(SkillArgumentError):
        await service.run_skill_tool("s1", "   ", "demo_tool", {})
    with pytest.raises(SkillArgumentError):
        await service.run_skill_tool("s1", "demo", "   ", {})
    with pytest.raises(SkillArgumentError):
        await service.run_skill_tool("s1", "demo", "demo_tool", "not-a-dict")  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_run_skill_tool_execution_failure_raises_execution_error(
    tmp_path: Path,
) -> None:
    """非参数校验类的执行失败（如依赖安装失败、工具内部报错）应抛 SkillExecutionError。"""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(skills_dir, registry_url="")
    runner = FakeSkillRunner(
        ToolResult(
            output=json.dumps({"error": "技能依赖安装失败: boom"}, ensure_ascii=False),
            is_error=True,
        )
    )
    service = _service(tmp_path, registry, runner)

    with pytest.raises(SkillExecutionError) as exc:
        await service.run_skill_tool("s1", "demo", "demo_tool", {})

    assert "技能依赖安装失败" in exc.value.message


@pytest.mark.asyncio
async def test_use_skill_search_fallback_does_not_recurse_for_inaccessible_skill(
    tmp_path: Path,
) -> None:
    """solution 会话（session_only）：搜索唯一命中会话外技能时应报未找到，而非无限递归。"""
    from types import SimpleNamespace

    registry = SkillRegistry(tmp_path / "skills", registry_url="")
    registry.search = lambda *a, **k: [  # type: ignore[method-assign]
        SimpleNamespace(
            skill_id="registry/outside",
            display_name="会话外技能",
            description="不在 solution 会话内",
        )
    ]
    service = _service(
        tmp_path,
        registry,
        session_only_resolver=lambda _sid: True,
    )
    with pytest.raises(SkillNotFoundError):
        await service.use_skill("s1", "会话外关键词")
