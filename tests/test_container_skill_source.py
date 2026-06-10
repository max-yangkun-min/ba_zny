"""容器全局 skill 读取 + 统一解析（slice 4）单测，用 fake runtime（无需真 docker）。"""

from __future__ import annotations

import json

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.skills.container_skill_source import GLOBAL_SKILLS_DIR, list_global_skills
from blade_agent.host.tool_host.skill import SkillToolProvider

_BLADE_MD = "---\nname: blade-cli\ndescription: Blade CLI 用法\n---\n# Blade CLI\n正文"
_MCP_MD = "---\nname: mcp2cli\ndescription: MCP 转 CLI\n---\n# mcp2cli\n正文"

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
        elif command.startswith("cat ") and "blade-cli/SKILL.md" in command:
            R.output = _BLADE_MD
        elif command.startswith("cat ") and "mcp2cli/SKILL.md" in command:
            R.output = _MCP_MD
        elif command.startswith("test -f "):
            R.exit_code = 1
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


@pytest.mark.asyncio
async def test_get_skill_content_resolves_container_skill(tmp_path):
    rt = _FakeRuntime()
    provider = SkillToolProvider(
        SkillRegistry((), registry_url=""),
        None,
        runtime_resolver=lambda _sid: rt,
        session_workspace_resolver=lambda _sid: tmp_path,
        session_skill_root_resolver=lambda _sid: tmp_path / ".agents" / "skills",
    )
    ctx = ToolCallContext(
        session_id="s1", cwd=str(tmp_path), loop_name="main",
        event_handler=None, tool_registry=None,
    )
    # blade-cli 只存在于容器全局，会话级目录为空
    res = await provider.call_tool("GetSkillContent", {"skill_id": "blade-cli"}, context=ctx)
    assert res.is_error is False
    payload = json.loads(res.output)
    assert payload["skill_id"] == "blade-cli"
    assert "# Blade CLI" in payload["content"]
    assert payload["has_tools"] is False
