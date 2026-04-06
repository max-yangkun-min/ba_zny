"""Builtin non-capability tools."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from blade_agent.core.events import emit
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

from ..sessions import SessionManager

_TOOL_RESULT_MAX_CHARS = 2000
_TOOL_RESULT_HEAD_CHARS = 800
_TOOL_RESULT_TAIL_CHARS = 800
_TOOL_RESULT_TRUNCATION_MARKER = "\n...[已截断]...\n"


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


def _coerce_int(
    value: Any,
    *,
    name: str,
    default: int,
    minimum: int = 0,
) -> int:
    if value in (None, ""):
        result = default
    else:
        try:
            result = int(value)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{name} 必须是整数") from exc
    if result < minimum:
        raise ValueError(f"{name} 必须大于等于 {minimum}")
    return result


def _serialize_timestamp(value: Any) -> str | None:
    return None if value in (None, "") else str(value)


def _truncate_tool_result(content: Any) -> str:
    text = str(content or "")
    if len(text) <= _TOOL_RESULT_MAX_CHARS:
        return text
    return (
        text[:_TOOL_RESULT_HEAD_CHARS]
        + _TOOL_RESULT_TRUNCATION_MARKER
        + text[-_TOOL_RESULT_TAIL_CHARS :]
    )


def _parse_tool_arguments(raw: Any) -> Any:
    if not isinstance(raw, str):
        return raw
    text = raw.strip()
    if not text:
        return {}
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return raw


def _has_visible_content(content: Any) -> bool:
    if isinstance(content, str):
        return bool(content.strip())
    return content not in (None, [], {})


class BuiltinToolProvider:
    name = "builtin"

    def __init__(self, session_manager: SessionManager | None = None) -> None:
        self._session_manager = session_manager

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
            ToolSpec(
                name="ListSessions",
                display_name="列出历史会话",
                description="列出当前用户的历史会话记录。",
                parameters={
                    "type": "object",
                    "properties": {
                        "limit": {
                            "type": "integer",
                            "description": "返回数量上限",
                            "default": 20,
                        },
                        "offset": {
                            "type": "integer",
                            "description": "偏移量",
                            "default": 0,
                        },
                    },
                },
            ),
            ToolSpec(
                name="GetSessionHistory",
                display_name="读取会话历史",
                description="读取指定会话的对话历史。",
                parameters={
                    "type": "object",
                    "properties": {
                        "session_id": {
                            "type": "string",
                            "description": "目标会话 ID",
                        },
                        "max_messages": {
                            "type": "integer",
                            "description": "最大消息数",
                            "default": 50,
                        },
                    },
                    "required": ["session_id"],
                },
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

        if local_name == "ListSessions":
            session_manager = self._session_manager
            if session_manager is None:
                return _json_error("session_manager 未注入")
            try:
                limit = _coerce_int(arguments.get("limit"), name="limit", default=20)
                offset = _coerce_int(arguments.get("offset"), name="offset", default=0)
            except ValueError as exc:
                return _json_error(str(exc))

            current_session = session_manager.index.get(context.session_id)
            if current_session is None:
                return _json_error(f"当前会话不存在: {context.session_id}")
            if not current_session.user_id:
                return _json_error("当前会话无用户归属，无法列出会话")

            sessions = session_manager.index.list_all(user_id=current_session.user_id)
            sessions.sort(key=lambda info: info.updated_at, reverse=True)
            if limit == 0:
                paged_sessions = []
            else:
                paged_sessions = sessions[offset : offset + limit]
            payload = {
                "sessions": [
                    {
                        "session_id": info.id,
                        "intent": info.intent,
                        "created_at": info.created_at.isoformat(),
                        "updated_at": info.updated_at.isoformat(),
                    }
                    for info in paged_sessions
                ]
            }
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "GetSessionHistory":
            session_manager = self._session_manager
            if session_manager is None:
                return _json_error("session_manager 未注入")

            session_id = str(arguments.get("session_id") or "").strip()
            if not session_id:
                return _json_error("session_id 参数必填")
            try:
                max_messages = _coerce_int(
                    arguments.get("max_messages"),
                    name="max_messages",
                    default=50,
                )
            except ValueError as exc:
                return _json_error(str(exc))

            current_session = session_manager.index.get(context.session_id)
            if current_session is None:
                return _json_error(f"当前会话不存在: {context.session_id}")
            if not current_session.user_id:
                return _json_error("当前会话无用户归属，无法读取历史")
            target_session = session_manager.index.get(session_id)
            if target_session is None:
                return _json_error(f"目标会话不存在: {session_id}")
            if target_session.user_id != current_session.user_id:
                return _json_error("无权访问该会话")

            history_store = session_manager.history_store(session_id)
            load_all_entries = getattr(history_store, "all_entries", None)
            if callable(load_all_entries):
                history_entries = load_all_entries()
            else:
                history_entries = history_store.entries()
            messages: list[dict[str, Any]] = []
            tool_names: dict[str, str] = {}
            for entry in history_entries:
                kind = str(entry.get("kind") or "")
                timestamp = _serialize_timestamp(entry.get("timestamp"))
                if kind == "message":
                    message = entry.get("message")
                    if not isinstance(message, dict):
                        continue
                    role = str(message.get("role") or "")
                    if role == "user":
                        messages.append(
                            {
                                "type": "user",
                                "timestamp": timestamp,
                                "content": message.get("content", ""),
                            }
                        )
                        continue
                    if role == "assistant":
                        if _has_visible_content(message.get("content")):
                            messages.append(
                                {
                                    "type": "assistant",
                                    "timestamp": timestamp,
                                    "content": message.get("content", ""),
                                }
                            )
                        for raw_tool_call in message.get("tool_calls") or []:
                            if not isinstance(raw_tool_call, dict):
                                continue
                            function = raw_tool_call.get("function")
                            if not isinstance(function, dict):
                                function = {}
                            tool_call_id = str(raw_tool_call.get("id") or "")
                            tool_name = str(function.get("name") or "")
                            if tool_call_id and tool_name:
                                tool_names[tool_call_id] = tool_name
                            messages.append(
                                {
                                    "type": "tool_call",
                                    "timestamp": timestamp,
                                    "tool_call_id": tool_call_id,
                                    "tool_name": tool_name,
                                    "arguments": _parse_tool_arguments(
                                        function.get("arguments", "")
                                    ),
                                }
                            )
                        continue
                    if role == "tool":
                        tool_call_id = str(message.get("tool_call_id") or "")
                        messages.append(
                            {
                                "type": "tool_result",
                                "timestamp": timestamp,
                                "tool_call_id": tool_call_id,
                                "tool_name": tool_names.get(tool_call_id, ""),
                                "content": _truncate_tool_result(message.get("content", "")),
                            }
                        )
                        continue
                    continue
                if kind == "ask_user_answer":
                    data = entry.get("data")
                    if not isinstance(data, dict):
                        data = {"value": data}
                    messages.append(
                        {
                            "type": "ask_user_answer",
                            "timestamp": timestamp,
                            "content": data.get("answer", ""),
                            "data": data,
                        }
                    )

            if max_messages == 0:
                messages = []
            else:
                messages = messages[-max_messages:]
            payload = {
                "session_id": target_session.id,
                "intent": target_session.intent,
                "messages": messages,
            }
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        return _json_error(f"未知工具: {tool_name}")
