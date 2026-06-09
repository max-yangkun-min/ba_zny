from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolCallContext, ToolResult
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.tool_host import MutableLoopToolRegistry, SkillToolProvider, ToolRegistry
from tests._helpers import make_skill_disk_path


class FakeSkillRunner:
    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
        env: dict | None = None,
    ) -> ToolResult:
        return ToolResult(output=json.dumps({"ok": True}, ensure_ascii=False))


def _context(tmp_path: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
    )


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


@pytest.mark.asyncio
async def test_get_skill_content_not_found_lists_available_skills_and_search_hint(
    tmp_path: Path,
) -> None:
    builtin_dir = tmp_path / "skills"
    session_dir = tmp_path / ".agents" / "skills"
    _write_skill(builtin_dir, "builtin-demo", "builtin-demo")
    _write_skill(session_dir, make_skill_disk_path("session", "demo"), "session/demo")
    registry = SkillRegistry(builtin_dir, registry_url="")
    provider = SkillToolProvider(registry, FakeSkillRunner())

    result = await provider.call_tool(
        "GetSkillContent",
        {"skill_id": "missing-skill"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    payload = json.loads(result.output)
    assert payload["error"] == "Skill 'missing-skill' not found"
    assert payload["available_skills"] == ["builtin-demo", "session/demo"]
    assert "当前已加载的本地技能见 available_skills" in payload["hint"]
    assert "SearchSkills" in payload["hint"]


@pytest.mark.asyncio
async def test_get_skill_content_not_found_without_local_skills_prompts_search(
    tmp_path: Path,
) -> None:
    registry_dir = tmp_path / "skills"
    registry_dir.mkdir(parents=True, exist_ok=True)
    registry = SkillRegistry(registry_dir, registry_url="")
    provider = SkillToolProvider(registry, FakeSkillRunner())

    result = await provider.call_tool(
        "GetSkillContent",
        {"skill_id": "missing-skill"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    payload = json.loads(result.output)
    assert payload["error"] == "Skill 'missing-skill' not found"
    assert "available_skills" not in payload
    assert "当前没有已加载的本地技能" in payload["hint"]
    assert "SearchSkills" in payload["hint"]


@pytest.mark.asyncio
async def test_get_skill_content_passes_registry_token_to_remote_resolve(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry_dir = tmp_path / "skills"
    registry_dir.mkdir(parents=True, exist_ok=True)
    registry = SkillRegistry(registry_dir, registry_url="https://skills.example")
    provider = SkillToolProvider(
        registry,
        FakeSkillRunner(),
        registry_token_resolver=lambda session_id: f"token-for-{session_id}",
    )
    captured: dict[str, Any] = {}

    def fake_resolve_skill(
        skill_name: str,
        dest_dir: Path,
        *,
        registry_token: str | None = None,
    ):
        captured["skill_name"] = skill_name
        captured["dest_dir"] = dest_dir
        captured["registry_token"] = registry_token
        return None

    monkeypatch.setattr(registry, "resolve_skill", fake_resolve_skill)

    result = await provider.call_tool(
        "GetSkillContent",
        {"skill_id": "user123/private"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert captured["skill_name"] == "user123/private"
    assert captured["registry_token"] == "token-for-s1"


@pytest.mark.skill_list_gate
@pytest.mark.asyncio
async def test_run_skill_tool_requires_list_skill_tools_first(tmp_path: Path) -> None:
    """没调 ListSkillTools 就直接 RunSkillTool 必须被拦截。"""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(skills_dir, registry_url="")
    provider = SkillToolProvider(registry, FakeSkillRunner())
    ctx = _context(tmp_path)

    blocked = await provider.call_tool(
        "RunSkillTool",
        {
            "skill_id": "demo",
            "tool_name": "demo_tool",
            "display_name": "演示工具",
            "args": {},
        },
        context=ctx,
    )
    assert blocked.is_error is True
    payload = json.loads(blocked.output)
    assert "ListSkillTools" in payload["error"]
    assert "demo" in payload["error"]

    list_result = await provider.call_tool(
        "ListSkillTools", {"skill_id": "demo"}, context=ctx,
    )
    assert list_result.is_error is False

    allowed = await provider.call_tool(
        "RunSkillTool",
        {
            "skill_id": "demo",
            "tool_name": "demo_tool",
            "display_name": "演示工具",
            "args": {},
        },
        context=ctx,
    )
    assert allowed.is_error is False


@pytest.mark.skill_list_gate
@pytest.mark.asyncio
async def test_run_skill_tool_gate_isolates_loops(tmp_path: Path) -> None:
    """parent loop 调过 list 不应让 fork loop 的 run 通过。"""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(skills_dir, registry_url="")
    provider = SkillToolProvider(registry, FakeSkillRunner())

    parent_ctx = _context(tmp_path)
    fork_ctx = ToolCallContext(
        session_id=parent_ctx.session_id,
        loop_name="fork-1",
        cwd=parent_ctx.cwd,
        event_handler=None,
        mode="executing",
    )

    list_result = await provider.call_tool(
        "ListSkillTools", {"skill_id": "demo"}, context=parent_ctx,
    )
    assert list_result.is_error is False

    blocked = await provider.call_tool(
        "RunSkillTool",
        {
            "skill_id": "demo",
            "tool_name": "demo_tool",
            "display_name": "演示工具",
            "args": {},
        },
        context=fork_ctx,
    )
    assert blocked.is_error is True


@pytest.mark.asyncio
async def test_load_skill_tools_does_not_require_list_skill_tools_first(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(skills_dir, registry_url="")
    provider = SkillToolProvider(registry, FakeSkillRunner())
    loop_registry = MutableLoopToolRegistry(ToolRegistry())
    ctx = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
        tool_registry=loop_registry,
    )

    result = await provider.call_tool(
        "LoadSkillTools",
        {"skill_id": "demo", "tool_names": ["demo_tool"]},
        context=ctx,
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    assert payload["loaded_tools"][0]["name"] == "demo_tool"


@pytest.mark.asyncio
async def test_load_skill_tools_rejects_ambiguous_compact_skill_name(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    session_dir = tmp_path / ".agents" / "skills"
    _write_skill(session_dir, "PPT创作", "PPT创作")
    _write_skill(session_dir, "PPT 创作", "PPT 创作")
    registry = SkillRegistry(skills_dir, registry_url="")
    provider = SkillToolProvider(registry, FakeSkillRunner())
    loop_registry = MutableLoopToolRegistry(ToolRegistry())
    ctx = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
        tool_registry=loop_registry,
    )

    result = await provider.call_tool(
        "LoadSkillTools",
        {"skill_id": "PPT  创作"},
        context=ctx,
    )

    assert result.is_error is True
    payload = json.loads(result.output)
    assert payload["matching_skill_ids"] == ["PPT 创作", "PPT创作"]
    assert "完整 skill_id" in payload["hint"]


@pytest.mark.asyncio
async def test_load_skill_tools_rejects_unknown_tool_name(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo", "demo")
    registry = SkillRegistry(skills_dir, registry_url="")
    provider = SkillToolProvider(registry, FakeSkillRunner())
    loop_registry = MutableLoopToolRegistry(ToolRegistry())
    ctx = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
        tool_registry=loop_registry,
    )

    result = await provider.call_tool(
        "LoadSkillTools",
        {"skill_id": "demo", "tool_names": ["missing_tool"]},
        context=ctx,
    )

    assert result.is_error is True
    payload = json.loads(result.output)
    assert "missing_tool" in payload["error"]


@pytest.mark.asyncio
async def test_load_skill_tools_rejects_invalid_function_name(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "demo", "demo")
    tools_py = skills_dir / "demo" / "tools.py"
    tools_py.write_text(
        "from langchain_core.tools import tool\n\n"
        "@tool(\"bad.name\")\n"
        "def bad_name(city: str) -> dict:\n"
        "    \"\"\"Return a city payload.\"\"\"\n"
        "    return {\"city\": city}\n",
        encoding="utf-8",
    )
    registry = SkillRegistry(skills_dir, registry_url="")
    provider = SkillToolProvider(registry, FakeSkillRunner())
    loop_registry = MutableLoopToolRegistry(ToolRegistry())
    ctx = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
        tool_registry=loop_registry,
    )

    result = await provider.call_tool(
        "LoadSkillTools",
        {"skill_id": "demo"},
        context=ctx,
    )

    assert result.is_error is True
    payload = json.loads(result.output)
    assert "bad.name" in payload["error"]
    assert loop_registry.resolve_from_llm("bad.name") is None
