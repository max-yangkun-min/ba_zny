from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolCallContext, ToolResult
from blade_agent.host.tool_host import LangChainToolAdapter


class FakeSkillRunner:
    def __init__(self) -> None:
        self.calls: list[tuple[Path, str, dict, dict | None]] = []

    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict,
        *,
        injections: dict | None = None,
        env: dict | None = None,
    ) -> ToolResult:
        self.calls.append((skill_dir, tool_name, arguments, injections))
        return ToolResult(output="42")


@pytest.fixture
def skill_dir(tmp_path: Path) -> Path:
    directory = tmp_path / "demo_skill"
    directory.mkdir()
    (directory / "tools.py").write_text(
        """
from langchain_core.tools import tool


@tool("sum_numbers")
def sum_numbers(a: int, b: int) -> int:
    \"\"\"Add two integers.\"\"\"
    return a + b


sum_numbers.metadata = {"display_name": "数字求和"}
""".strip()
        + "\n",
        encoding="utf-8",
    )
    return directory


@pytest.mark.asyncio
async def test_langchain_tool_adapter_extracts_schema_and_forwards_call(skill_dir: Path) -> None:
    runner = FakeSkillRunner()
    adapter = LangChainToolAdapter(skill_dir, runner)

    tools = adapter.list_tools()
    result = await adapter.call_tool(
        "sum_numbers",
        {"a": 1, "b": 2},
        context=ToolCallContext(session_id="s1", loop_name="root", cwd=str(skill_dir.parent)),
    )

    assert len(tools) == 1
    assert tools[0].name == "sum_numbers"
    assert tools[0].display_name == "数字求和"
    assert tools[0].parameters["properties"]["a"]["type"] == "integer"
    assert result.output == "42"
    assert runner.calls == [
        (
            skill_dir,
            "sum_numbers",
            {"a": 1, "b": 2},
            {"session_dir": str(skill_dir.parent)},
        )
    ]
