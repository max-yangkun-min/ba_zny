"""容器全局 skill 读取 + 统一解析（slice 4）单测，用 fake runtime（无需真 docker）。"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.skills import SkillRegistry
from blade_agent.host.skills.container_skill_source import (
    GLOBAL_SKILLS_DIR,
    list_global_skills,
    list_global_skills_from_directory,
)
from blade_agent.host.skills.use_service import SkillUseService

_BLADE_MD = "---\nname: blade-cli\ndescription: Blade CLI 用法\n---\n# Blade CLI\n正文"
_MCP_MD = "---\nname: mcp2cli\ndescription: MCP 转 CLI\n---\n# mcp2cli\n正文"
_BLADE_TOOLS = (
    "from langchain_core.tools import tool\n\n"
    "@tool(\"inspect\")\n"
    "def inspect(path: str, limit: int = 20) -> dict:\n"
    "    \"\"\"Inspect a path.\"\"\"\n"
    "    return {}\n"
)

# 模拟 list_global_skills 那条 shell 命令的输出：<name>\n<md>\0 ...
_LIST_OUTPUT = f"blade-cli\n{_BLADE_MD}\0mcp2cli\n{_MCP_MD}\0"


class _FakeRuntime:
    """run_command 按命令返回预设输出，模拟容器 exec。"""

    def __init__(self) -> None:
        self.commands: list[str] = []

    async def run_command(self, command, *, cwd=".", timeout=120, env=None):
        self.commands.append(command)

        class R:
            exit_code = 0
            output = ""

        if "for s in" in command:  # 列举命令
            R.output = _LIST_OUTPUT
        elif "BLADE_PYFILE" in command:  # _read_container_py_files 的 find 命令
            if "blade-cli" in command:
                R.output = f"\n===BLADE_PYFILE:tools.py===\n{_BLADE_TOOLS}"
        elif command.startswith("cat ") and "blade-cli/SKILL.md" in command:
            R.output = _BLADE_MD
        elif command.startswith("cat ") and "mcp2cli/SKILL.md" in command:
            R.output = _MCP_MD
        return R()


@pytest.mark.asyncio
async def test_list_global_skills_parses_metas():
    rt = _FakeRuntime()

    async def exec_fn(cmd):
        res = await rt.run_command(cmd)
        return res.exit_code, res.output

    metas = await list_global_skills(exec_fn)
    by_id = {m.skill_id: m for m in metas}
    assert set(by_id) == {"blade-cli", "mcp2cli"}
    assert by_id["blade-cli"].source_kind == "container"
    assert by_id["blade-cli"].description == "Blade CLI 用法"
    assert by_id["blade-cli"].md_path == f"{GLOBAL_SKILLS_DIR}/blade-cli/SKILL.md"


def test_list_global_skills_from_bind_source_matches_container_output(tmp_path: Path):
    for directory, content in (("blade-cli", _BLADE_MD), ("mcp2cli", _MCP_MD)):
        skill_dir = tmp_path / directory
        skill_dir.mkdir()
        (skill_dir / "SKILL.md").write_text(content, encoding="utf-8")

    metas = list_global_skills_from_directory(tmp_path)

    by_id = {meta.skill_id: meta for meta in metas}
    assert set(by_id) == {"blade-cli", "mcp2cli"}
    assert by_id["blade-cli"].source_kind == "container"
    assert by_id["blade-cli"].description == "Blade CLI 用法"
    assert by_id["blade-cli"].md_path == f"{GLOBAL_SKILLS_DIR}/blade-cli/SKILL.md"


@pytest.mark.asyncio
async def test_use_skill_resolves_container_skill(tmp_path):
    rt = _FakeRuntime()
    service = SkillUseService(
        SkillRegistry((), registry_url=""),
        None,
        runtime_resolver=lambda _sid: rt,
        session_workspace_resolver=lambda _sid: tmp_path,
        session_skill_root_resolver=lambda _sid: tmp_path / ".agents" / "skills",
    )
    # blade-cli 只存在于容器全局，会话级目录为空
    payload = await service.use_skill("s1", "blade-cli")
    assert payload["skill_id"] == "blade-cli"
    assert "# Blade CLI" in payload["content"]
    assert payload["tools"][0]["name"] == "inspect"


@pytest.mark.asyncio
async def test_container_skill_tool_schema_uses_static_tools_source(tmp_path):
    rt = _FakeRuntime()
    service = SkillUseService(
        SkillRegistry((), registry_url=""),
        None,
        runtime_resolver=lambda _sid: rt,
        session_workspace_resolver=lambda _sid: tmp_path,
        session_skill_root_resolver=lambda _sid: tmp_path / ".agents" / "skills",
    )

    payload = await service.use_skill("s1", "blade-cli")
    schema = await service._tool_schema(
        "s1",
        type("Meta", (), {"source_kind": "container"})(),
        Path("/root/.agents/skills/blade-cli"),
        "inspect",
    )

    assert payload["tools"][0]["name"] == "inspect"
    assert schema["properties"]["path"]["type"] == "string"
    assert schema["properties"]["limit"]["default"] == 20
