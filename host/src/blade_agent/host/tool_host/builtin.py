"""Builtin non-capability tools."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

from .html_render import (
    HTML_RENDER_TOOL_NAME,
    disabled_html_render_tool_result,
    make_html_render_tool_spec,
    render_html,
)


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


class BuiltinToolProvider:
    name = "builtin"

    def __init__(
        self,
        *,
        enable_html_render_tool: bool = False,
    ) -> None:
        self._enable_html_render_tool = enable_html_render_tool

    def list_tools(self) -> list[ToolSpec]:
        tools = [
            ToolSpec(
                name="AskUserQuestion",
                display_name="向用户提问",
                description="向用户提出 1-4 个问题并暂停执行。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "questions": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 4,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "question": {
                                        "type": "string",
                                        "description": "问题文本",
                                    },
                                    "options": {
                                        "type": "array",
                                        "minItems": 2,
                                        "maxItems": 4,
                                        "items": {
                                            "type": "object",
                                            "properties": {
                                                "label": {
                                                    "type": "string",
                                                    "description": "选项标题",
                                                },
                                                "description": {
                                                    "type": "string",
                                                    "description": "选项说明",
                                                },
                                            },
                                            "required": ["label", "description"],
                                        },
                                    },
                                    "multiSelect": {
                                        "type": "boolean",
                                        "description": "是否允许多选。默认 false（单选）；设为 true 时用户可勾选多个选项。",
                                    },
                                },
                                "required": ["question", "options"],
                            },
                        }
                    },
                    "required": ["description", "questions"],
                },
            ),
            ToolSpec(
                name="ExitPlanMode",
                display_name="退出规划模式",
                description="提交 PLAN.yaml 并等待用户确认。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                    },
                    "required": ["description"],
                },
            ),
        ]
        if self._enable_html_render_tool:
            tools.append(make_html_render_tool_spec())
        return tools

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        local_name = tool_name.removeprefix(f"{self.name}:")

        if local_name == "AskUserQuestion":
            questions = arguments.get("questions")
            if isinstance(questions, str):
                try:
                    questions = json.loads(questions)
                except (TypeError, json.JSONDecodeError):
                    return _json_error("questions 必须是数组")
            if not isinstance(questions, list):
                return _json_error("questions 必须是数组")
            if not questions:
                return _json_error("questions 不能为空")
            if len(questions) > 4:
                return _json_error("questions 最多支持 4 个")
            return ToolResult(output=json.dumps({"questions": questions}, ensure_ascii=False))

        if local_name == "ExitPlanMode":
            plan_path = Path(context.cwd) / "PLAN.yaml"
            if plan_path.exists():
                plan = plan_path.read_text(encoding="utf-8")
            else:
                plan = "（未找到 PLAN.yaml）"
            return ToolResult(
                output=json.dumps(
                    {"status": "awaiting_confirmation", "plan": plan},
                    ensure_ascii=False,
                )
            )

        if local_name == HTML_RENDER_TOOL_NAME:
            if not self._enable_html_render_tool:
                return disabled_html_render_tool_result()
            return render_html(arguments)

        return _json_error(f"未知工具: {tool_name}")
