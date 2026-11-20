from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import ReadResult
from blade_agent.host.tool_host import (
    BuiltinToolProvider,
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
    assert file_system.read_paths == [
        f"{to_display_cwd(tmp_path)}/PLAN.yaml"
    ]
