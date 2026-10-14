from __future__ import annotations

import json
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
