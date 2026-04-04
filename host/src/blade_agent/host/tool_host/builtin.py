"""Builtin non-capability tools."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from blade_agent.core.events import emit
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


class BuiltinToolProvider:
    name = "builtin"

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="AskUserQuestion",
                display_name="向用户提问",
                description="向用户提出 1-4 个问题并暂停执行。",
                parameters={
                    "type": "object",
                    "properties": {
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
                                },
                                "required": ["question", "options"],
                            },
                        }
                    },
                    "required": ["questions"],
                },
            ),
            ToolSpec(
                name="Artifact",
                display_name="创建产物",
                description="创建或更新前端可预览的产物。",
                parameters={
                    "type": "object",
                    "properties": {
                        "file_path": {"type": "string", "description": "文件路径"},
                        "title": {"type": "string", "description": "展示标题"},
                        "content_type": {"type": "string", "description": "内容类型"},
                        "content": {"type": "string", "description": "产物内容"},
                        "action": {
                            "type": "string",
                            "description": "created 或 updated",
                            "default": "created",
                        },
                    },
                    "required": ["file_path", "content"],
                },
            ),
            ToolSpec(
                name="ExitPlanMode",
                display_name="退出规划模式",
                description="提交 PLAN.yaml 并等待用户确认。",
                parameters={"type": "object", "properties": {}},
            ),
        ]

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

        if local_name == "Artifact":
            file_path = str(arguments.get("file_path", "")).strip()
            content = arguments.get("content")
            if not file_path:
                return _json_error("file_path 参数必填")
            if not isinstance(content, str):
                return _json_error("content 必须是字符串")
            action = str(arguments.get("action") or "created")
            if action not in {"created", "updated"}:
                return _json_error("action 必须是 created 或 updated")
            resolved_path = Path(file_path)
            if not resolved_path.is_absolute():
                resolved_path = Path(context.cwd) / resolved_path
            session_dir = Path(context.cwd).resolve()
            try:
                normalized_path = str(resolved_path.resolve().relative_to(session_dir))
            except ValueError:
                normalized_path = str(resolved_path.resolve())
            payload = {
                "file_path": normalized_path,
                "title": str(arguments.get("title") or Path(file_path).name),
                "content_type": str(arguments.get("content_type") or "text/plain"),
                "content": content,
            }
            emit(
                context.event_handler,
                f"artifact:{action}",
                context.session_id,
                **payload,
            )
            return ToolResult(output=json.dumps(payload, ensure_ascii=False), metadata=payload)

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

        return _json_error(f"未知工具: {tool_name}")
