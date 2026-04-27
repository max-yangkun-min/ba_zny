from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolCallContext, ToolResult
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.tool_host import SkillToolProvider
from tests._helpers import make_skill_disk_path


class FakeSkillRunner:
    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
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
    session_dir = tmp_path / ".agent" / "skills"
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
