"""Expose the fork tool executed by the Go runner."""

from __future__ import annotations

from typing import Any

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION


class ForkToolProvider:
    name = "fork"

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="Agent",
                display_name="派生子智能体",
                description="启动一个子智能体执行子任务。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "prompt": {
                            "type": "string",
                            "description": (
                                "子智能体任务描述。"
                                "如果希望子智能体使用某个技能，需要在任务描述中明确指出技能名称。"
                            ),
                        },
                    },
                    "required": ["description", "prompt"],
                },
            )
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        return ToolResult(output="子智能体由 runner 执行", is_error=True)
