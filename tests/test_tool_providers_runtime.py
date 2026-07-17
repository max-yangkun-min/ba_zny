from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolResult, ToolSpec
from blade_agent.host.tool_host import (
    BuiltinToolProvider,
    ForkRequest,
    ForkToolProvider,
    ToolRegistry,
)
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

from ._tool_providers_helpers import (
    CollectingHandler,
    _context,
)


@pytest.mark.asyncio
async def test_builtin_tool_provider_excludes_artifact_and_reads_plan(tmp_path: Path) -> None:
    handler = CollectingHandler()
    provider = BuiltinToolProvider()
    (tmp_path / "PLAN.yaml").write_text("title: demo\n", encoding="utf-8")
    tool_names = [tool.name for tool in provider.list_tools()]

    ask_result = await provider.call_tool(
        "AskUserQuestion",
        {
            "questions": [
                {
                    "question": "继续吗？",
                    "options": [
                        {"label": "继续", "description": "继续执行"},
                        {"label": "停止", "description": "停止执行"},
                    ],
                }
            ]
        },
        context=_context(tmp_path, handler),
    )
    exit_result = await provider.call_tool("ExitPlanMode", {}, context=_context(tmp_path, handler))

    assert tool_names == [
        "AskUserQuestion",
        "ExitPlanMode",
    ]
    assert json.loads(ask_result.output)["questions"][0]["question"] == "继续吗？"
    assert handler.events == []
    assert json.loads(exit_result.output)["plan"] == "title: demo\n"


@pytest.mark.asyncio
async def test_builtin_ask_user_repairs_stringified_questions_and_pauses_with_normalized_data(
    tmp_path: Path,
) -> None:
    provider = BuiltinToolProvider()
    questions = """
    [{"question": "当前没有"新闻情报查询"技能，如何继续？", "options": [
      {"label": "使用其他方式", "description": "改用网络搜索"},
      {"label": "取消任务", "description": "暂不继续"}
    ], "multiSelect": false}]
    """

    result = await provider.call_tool(
        "AskUserQuestion",
        {"description": "确认后续方式", "questions": questions},
        context=replace(_context(tmp_path), tool_call_id="ask-1"),
    )

    assert result.is_error is False
    assert json.loads(result.output)["questions"][0]["question"] == (
        '当前没有"新闻情报查询"技能，如何继续？'
    )
    assert result.pause == {
        "name": "builtin:AskUserQuestion",
        "arguments": {
            "description": "确认后续方式",
            "questions": json.loads(result.output)["questions"],
        },
        "tool_call_id": "ask-1",
    }


@pytest.mark.asyncio
async def test_fork_tool_provider_passes_subset_registry() -> None:
    captured: list[ForkRequest] = []

    async def spawn(request: ForkRequest) -> ToolResult:
        captured.append(request)
        assert request.tool_registry is not None
        assert request.tool_registry.list_runtime_names() == ["bash:Bash"]
        return ToolResult(output="child done")

    registry = ToolRegistry()
    registry.register(type("BashProvider", (), {
        "name": "bash",
        "list_tools": lambda self: [ToolSpec(name="Bash", display_name="执行命令", description="", parameters={})],
        "call_tool": lambda self, tool_name, arguments, *, context: ToolResult(output="ok"),
    })())
    fork_provider = ForkToolProvider(spawn, tool_registry=registry)
    registry.register(fork_provider)

    result = await fork_provider.call_tool(
        "Agent",
        {"description": "执行子任务", "prompt": "分析日志"},
        context=_context(Path.cwd(), max_turns=12),
    )

    assert result.output == "child done"
    assert captured[0].description == "执行子任务"
    assert captured[0].max_turns == 12


def test_fork_tool_description_schema_uses_shared_intent_copy() -> None:
    async def spawn(request: ForkRequest) -> ToolResult:
        return ToolResult(output="child done")

    provider = ForkToolProvider(spawn)
    spec = provider.list_tools()[0]

    description_schema = spec.parameters["properties"]["description"]["description"]
    assert description_schema == TOOL_INTENT_DESCRIPTION


@pytest.mark.asyncio
async def test_fork_tool_provider_looks_up_plan_tracker_by_session() -> None:
    captured: list[ForkRequest] = []
    trackers = {"s1": object(), "s2": object()}

    async def spawn(request: ForkRequest) -> ToolResult:
        captured.append(request)
        return ToolResult(output="child done")

    fork_provider = ForkToolProvider(
        spawn,
        get_plan_tracker=lambda session_id: trackers.get(session_id),
    )

    await fork_provider.call_tool(
        "Agent",
        {"description": "执行子任务", "prompt": "分析日志"},
        context=_context(Path.cwd()),
    )

    assert captured[0].plan_progress_tracker is trackers["s1"]
