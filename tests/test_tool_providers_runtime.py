from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import ReadResult
from blade_agent.core.runtime.types import ToolResult, ToolSpec
from blade_agent.host.tool_host import (
    BuiltinToolProvider,
    DynamicToolEntry,
    ForkRequest,
    ForkToolProvider,
    MutableLoopToolRegistry,
    ToolRegistry,
)
from blade_agent.host.paths import to_display_cwd
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

from ._tool_providers_helpers import (
    CollectingHandler,
    _context,
)


class _PlanFileSystem:
    """只回答 PLAN.yaml 的最小 FileSystem，用于验证读取走运行时而不是宿主磁盘。

    ``plan=None`` 模拟文件不存在，``error`` 模拟运行时读取失败。
    """

    def __init__(self, plan: str | None, *, error: Exception | None = None) -> None:
        self._plan = plan
        self._error = error
        self.read_paths: list[str] = []

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        self.read_paths.append(path)
        if self._error is not None:
            raise self._error
        if self._plan is None:
            raise FileNotFoundError(path)
        return ReadResult(self._plan, "sum-plan", len(self._plan.splitlines()))


@pytest.mark.asyncio
async def test_builtin_tool_provider_lists_update_plan_and_reads_plan(tmp_path: Path) -> None:
    handler = CollectingHandler()
    file_system = _PlanFileSystem("title: demo\n")
    provider = BuiltinToolProvider(file_system=file_system)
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
        "update_plan",
    ]
    assert json.loads(ask_result.output)["questions"][0]["question"] == "继续吗？"
    assert handler.events == []
    assert json.loads(exit_result.output)["plan"] == "title: demo\n"
    # 路径按运行时视角解析后交给 file_system，不是宿主路径
    assert file_system.read_paths == [
        f"{to_display_cwd(tmp_path)}/PLAN.yaml"
    ]


@pytest.mark.asyncio
async def test_builtin_exit_plan_mode_reads_runtime_not_host_disk(tmp_path: Path) -> None:
    """宿主上同名的 PLAN.yaml 不得影响结果——daemon 会话里它是另一台机器的文件。"""
    (tmp_path / "PLAN.yaml").write_text("title: host-copy\n", encoding="utf-8")
    provider = BuiltinToolProvider(file_system=_PlanFileSystem("title: runtime\n"))

    result = await provider.call_tool("ExitPlanMode", {}, context=_context(tmp_path))

    assert json.loads(result.output)["plan"] == "title: runtime\n"


@pytest.mark.asyncio
async def test_builtin_exit_plan_mode_reports_missing_plan(tmp_path: Path) -> None:
    provider = BuiltinToolProvider(file_system=_PlanFileSystem(None))

    result = await provider.call_tool("ExitPlanMode", {}, context=_context(tmp_path))

    payload = json.loads(result.output)
    assert payload["status"] == "awaiting_confirmation"
    assert payload["plan"] == "（未找到 PLAN.yaml）"


@pytest.mark.asyncio
async def test_builtin_exit_plan_mode_without_file_system_reports_missing_plan(
    tmp_path: Path,
) -> None:
    result = await BuiltinToolProvider().call_tool(
        "ExitPlanMode", {}, context=_context(tmp_path)
    )

    assert json.loads(result.output)["plan"] == "（未找到 PLAN.yaml）"


@pytest.mark.asyncio
async def test_builtin_exit_plan_mode_reports_runtime_failure_as_tool_error(
    tmp_path: Path,
) -> None:
    """运行时读不到不等于没有计划：后者可重试，不能让用户去确认一份空计划。"""
    provider = BuiltinToolProvider(
        file_system=_PlanFileSystem(None, error=OSError("sandbox daemon unreachable"))
    )

    result = await provider.call_tool("ExitPlanMode", {}, context=_context(tmp_path))

    assert result.is_error is True
    payload = json.loads(result.output)
    assert payload["error_code"] == "plan_read_failed"
    assert "sandbox daemon unreachable" in payload["error"]


@pytest.mark.asyncio
async def test_builtin_update_plan_validates_and_returns_fixed_success(tmp_path: Path) -> None:
    provider = BuiltinToolProvider()
    valid_arguments = {
        "plan": [
            {"step": "实现后端工具", "status": "completed"},
            {"step": "接入前端卡片", "status": "in_progress"},
            {"step": "验证历史加载", "status": "pending"},
        ],
    }

    result = await provider.call_tool(
        "update_plan",
        valid_arguments,
        context=_context(tmp_path),
    )
    duplicate_running = await provider.call_tool(
        "update_plan",
        {
            "plan": [
                {"step": "步骤一", "status": "in_progress"},
                {"step": "步骤二", "status": "in_progress"},
            ]
        },
        context=_context(tmp_path),
    )
    planning = await provider.call_tool(
        "update_plan",
        {"plan": []},
        context=_context(tmp_path, mode="planning"),
    )

    assert result.output == "Plan updated"
    assert result.is_error is False
    assert duplicate_running.is_error is True
    assert "最多只能有一个步骤" in json.loads(duplicate_running.output)["error"]
    assert planning.is_error is True
    assert "规划模式不可用" in json.loads(planning.output)["error"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("arguments", "error_text"),
    [
        ({}, "plan 必须是数组"),
        ({"plan": "[]"}, "plan 必须是数组"),
        ({"plan": [{"step": "", "status": "pending"}]}, "缺少步骤文本"),
        ({"plan": [{"step": "执行", "status": "running"}]}, "status 必须是"),
        ({"plan": [{"step": "执行", "status": []}]}, "status 必须是"),
        ({"plan": [{"step": "执行", "status": {}}]}, "status 必须是"),
        ({"plan": [{"step": "执行", "status": "pending", "id": "1"}]}, "不支持的字段"),
    ],
)
async def test_builtin_update_plan_rejects_invalid_arguments(
    tmp_path: Path,
    arguments: dict[str, object],
    error_text: str,
) -> None:
    result = await BuiltinToolProvider().call_tool(
        "update_plan",
        arguments,
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert error_text in json.loads(result.output)["error"]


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


@pytest.mark.asyncio
async def test_fork_keeps_session_mcp_tools_but_not_dynamic_skill_tools() -> None:
    captured: list[ForkRequest] = []

    async def spawn(request: ForkRequest) -> ToolResult:
        captured.append(request)
        return ToolResult(output="child done")

    class DynamicProvider:
        name = "dynamic"

        async def call_tool(self, tool_name, arguments, *, context):
            return ToolResult(output=tool_name)

    base = ToolRegistry()
    fork_provider = ForkToolProvider(spawn)
    base.register(fork_provider)
    root = MutableLoopToolRegistry(base)
    provider = DynamicProvider()
    root.load_dynamic_tools([
        DynamicToolEntry("mcp_feishu:send_files", "mcp_feishu__send_files", ToolSpec(
            "mcp_feishu:send_files", "Send files", "Send files", {"type": "object"},
        ), provider, "send_files"),
        DynamicToolEntry("mcp_lazy:call_tool", "call_tool", ToolSpec(
            "mcp_lazy:call_tool", "Call MCP", "Call MCP", {"type": "object"},
        ), provider, "call_tool"),
        DynamicToolEntry("skill_dynamic:demo:tool", "demo_tool", ToolSpec(
            "skill_dynamic:demo:tool", "Skill tool", "Skill tool", {"type": "object"},
        ), provider, "demo_tool"),
    ])
    fork_provider.bind_tool_registry(root)
    await fork_provider.call_tool("Agent", {"description": "发送文件", "prompt": "请发送"}, context=_context(Path.cwd()))
    child = captured[0].tool_registry
    assert child is not None
    assert "mcp_feishu:send_files" in child.list_runtime_names()
    assert "mcp_lazy:call_tool" in child.list_runtime_names()
    assert "skill_dynamic:demo:tool" not in child.list_runtime_names()
    assert (await child.call_tool("mcp_feishu:send_files", {}, context=_context(Path.cwd()))).output == "send_files"
    excluded = ForkToolProvider(spawn, tool_registry=root, exclude_tools={"mcp_feishu:send_files"})
    filtered_child = excluded._child_registry(_context(Path.cwd()))
    assert filtered_child is not None
    assert "mcp_feishu:send_files" not in filtered_child.list_runtime_names()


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
