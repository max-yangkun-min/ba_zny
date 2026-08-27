"""``workflow:run`` 工具:主智能体前台跑一个已安装的工作流(设计 §3.4 单一路径)。

用户在 / 菜单选工作流 → 前端发「运行工作流 X」→ 模型调本工具 → 引擎在会话运行时
里执行 main.py,步骤 fork 以本次工具调用为锚点挂在会话里。子智能体看不到本工具。
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

RunWorkflowFn = Callable[..., Awaitable[ToolResult]]
ListWorkflowsFn = Callable[[str], list[dict[str, Any]]]


class WorkflowToolProvider:
    name = "workflow"

    def __init__(self, run_workflow: RunWorkflowFn, list_workflows: ListWorkflowsFn) -> None:
        self._run = run_workflow
        self._list = list_workflows

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="run",
                display_name="运行工作流",
                description=(
                    "运行用户已安装的工作流(多步编排),前台执行直到完成并返回最终输出。"
                    "只在用户明确要求运行某个工作流时调用;name 是工作流名。"
                    "工作流可声明输入参数:用户消息里的相关要求(如「参数名=值」或口头描述的语言/主题等)"
                    "必须映射进 inputs 一并传入;缺必填会报错列出参数,此时补齐参数重试。"
                    "结果里点名的未提供参数是可选项:仅当用户确实提出过对应要求而你没传时才带参重跑,"
                    "用户没提过的不要臆造值、不要重跑——工作流步骤可能有副作用。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "name": {"type": "string", "description": "工作流名(与 / 菜单里一致)"},
                        "inputs": {
                            "type": "object",
                            "additionalProperties": True,
                            "description": "工作流声明的输入参数(键值对)。缺必填参数时工具会报错并列出参数名与说明,按提示补齐后重试。",
                        },
                    },
                    "required": ["name"],
                },
            )
        ]

    async def call_tool(self, tool_name: str, arguments: dict[str, Any], *, context: ToolCallContext) -> ToolResult:
        local = tool_name.removeprefix(f"{self.name}:")
        if local != "run":
            return ToolResult(output=f"未知工具: {tool_name}", is_error=True)
        name = str(arguments.get("name") or "").strip()
        if not name:
            names = [w["name"] for w in self._list(context.session_id)]
            return ToolResult(output=f"name 必填。可用工作流: {', '.join(names) or '(无)'}", is_error=True)
        inputs = arguments.get("inputs")
        return await self._run(name, context, inputs if isinstance(inputs, dict) else None)
