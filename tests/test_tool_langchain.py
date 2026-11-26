from __future__ import annotations

import json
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


@pytest.mark.asyncio
async def test_legacy_tool_forms_share_schema_and_invocation(tmp_path: Path) -> None:
    from blade_agent.host.skills.loader import ToolLoader, load_langchain_tools

    tools_path = tmp_path / "tools.py"
    tools_path.write_text(
        '''
from __future__ import annotations
from typing import Annotated
from langchain_core.tools import BaseTool, InjectedToolArg, StructuredTool, tool
from langchain.pydantic_v1 import BaseModel, Field
from langchain.tools import InjectedToolArg as LegacyInjectedArg

class AdditionInput(BaseModel):
    value: Annotated[int, Field(gt=0)]
    increment: int = 3
    session_dir: Annotated[str, LegacyInjectedArg()] = Field(alias="runtime_dir")
    model_config = {"extra": "forbid"}

@tool("add", description="Add a default increment.", args_schema=AdditionInput, return_direct=True)
async def add(value: int, increment: int, session_dir: str) -> dict:
    return {"total": value + increment, "session": session_dir}

@tool(args_schema={"type": "object", "properties": {"count": {"type": "integer"}},
                   "required": ["count"], "additionalProperties": False})
def raw(count: int) -> int:
    """Return the count."""
    return count

class Double(BaseTool):
    name: str = "double"
    description: str = "Double an integer."

    def _run(self, value: int = 2) -> int:
        return 2 * value

double = Double()

def format_label(value: Annotated[str, Field(description="The label.")], count: int = 1) -> str:
    """Repeat a label.

    Args:
        count: Number of repetitions.
    """
    return value * count

repeat = StructuredTool.from_function(format_label, name="repeat", parse_docstring=True)

@tool
def location(session_dir: Annotated[str, InjectedToolArg]) -> str:
    """Return a runtime-only value."""
    return session_dir
''',
        encoding="utf-8",
    )

    raw_tools = {tool.name: tool for tool in load_langchain_tools(tools_path, tmp_path.name)}
    assert raw_tools["add"].return_direct
    assert set(raw_tools["add"].args) == {"value", "increment", "runtime_dir"}
    assert await raw_tools["add"].ainvoke({"value": "4", "session_dir": "real"}) == {
        "total": 7, "session": "real",
    }
    assert raw_tools["repeat"].invoke({"value": "a", "count": 2}) == "aa"
    assert await raw_tools["double"].ainvoke({}) == 4

    loader = ToolLoader([tmp_path.parent])
    tools = {tool.name: tool for tool in loader.load_skill_tools(tmp_path.name)}
    assert set(tools) == {"add", "double", "location", "raw", "repeat"}
    assert tools["raw"].parameters["additionalProperties"] is False
    assert tools["add"].description == "Add a default increment."
    assert set(tools["add"].parameters["properties"]) == {"value", "increment"}
    assert tools["add"].parameters["required"] == ["value"]
    assert tools["repeat"].parameters["properties"]["value"]["description"] == "The label."
    assert tools["repeat"].parameters["properties"]["count"]["description"] == "Number of repetitions."
    assert tools["location"].parameters["properties"] == {}
    result = await loader.execute_tool_with_injection(
        "add", {"value": 5, "runtime_dir": "caller"}, session_dir=tmp_path,
    )
    assert json.loads(result) == {"total": 8, "session": str(tmp_path)}


@pytest.mark.asyncio
async def test_smart_bid_loads_and_executes_all_seven_tools(tmp_path: Path) -> None:
    from docx import Document

    from blade_agent.host.sessions.history_writes import capture_pending_history_records
    from blade_agent.host.skills.loader import ToolLoader

    skills = (
        Path(__file__).resolve().parents[1]
        / "host/src/blade_agent/host/solutions/builtin/smart_bid/skills"
    )
    loader = ToolLoader([skills])
    tools = {tool.name: tool for tool in loader.load_skill_tools("bid_generate")}
    assert len(tools) == 7
    assert all("session_dir" not in tool.parameters["properties"] for tool in tools.values())

    for filename in ("招标文件.docx", "投标模板.docx"):
        doc = Document()
        doc.add_paragraph("测试项目")
        doc.save(tmp_path / filename)

    async def invoke(name: str, **arguments):
        result = json.loads(await loader.execute_tool_with_injection(
            name, arguments, session_dir=tmp_path,
        ))
        assert "error" not in result, result
        return result

    with capture_pending_history_records(history_path=tmp_path / "session.jsonl"):
        prepared = await invoke(
            "prepare_tender_workspace", tender_file="招标文件.docx", template_file="投标模板.docx",
        )
        assert Path(prepared["editable_template_file"]).is_file()
        assert (await invoke("prepare_document_reading"))["status"] == "ready"
        assert (await invoke("prepare_image_reading_batches", image_recognition_mode="filename_only"))[
            "status"
        ] == "lite_mode_complete"
        assert (await invoke("collect_image_insights"))["status"] == "empty"
        plan = await invoke("prepare_template_fill_plan")
        assert plan["status"] == "no_slots"
        assert Path(plan["output_file"]).is_file()
        assert (await invoke("inspect_bid_fill_requirements"))["status"] == "ready"
        result = await invoke("create_bid_docx")
        assert result["status"] == "created"
        assert Document(result["output_file"]).paragraphs[0].text == "测试项目"
