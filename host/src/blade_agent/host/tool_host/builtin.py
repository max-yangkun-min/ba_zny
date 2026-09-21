"""Builtin non-capability tools."""

from __future__ import annotations

import json
import logging
from typing import Any

from blade_agent.core.protocols.execution import FileSystem
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.paths import resolve_tool_path
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

from .html_render import (
    HTML_RENDER_TOOL_NAME,
    disabled_html_render_tool_result,
    make_html_render_tool_spec,
    render_html,
)
from ._util import activation_scope, json_error, scrub_host_path

logger = logging.getLogger(__name__)

PLAN_FILE_NAME = "PLAN.yaml"
_PLAN_NOT_FOUND = "（未找到 PLAN.yaml）"


def _builtin_json_error(message: str, *, code: str = "tool_error") -> ToolResult:
    return json_error(message, code)


def _repair_unescaped_string_quotes(value: str) -> str | None:
    """Repair a common LLM error inside stringified JSON arrays.

    Some models serialize ``questions`` as a JSON string and leave quotation
    marks in question text unescaped. Only repair quotes that cannot close the
    current JSON string, then let ``json.loads`` validate the result.
    """

    output: list[str] = []
    in_string = False
    escaped = False
    changed = False
    for index, char in enumerate(value):
        if not in_string:
            output.append(char)
            if char == '"':
                in_string = True
            continue
        if escaped:
            output.append(char)
            escaped = False
            continue
        if char == "\\":
            output.append(char)
            escaped = True
            continue
        if char != '"':
            output.append(char)
            continue

        next_index = index + 1
        while next_index < len(value) and value[next_index].isspace():
            next_index += 1
        next_char = value[next_index] if next_index < len(value) else ""
        if not next_char or next_char in ",:}]":
            output.append(char)
            in_string = False
        else:
            output.append('\\"')
            changed = True
    return "".join(output) if changed else None


def _decode_questions(value: Any) -> list[Any] | None:
    if isinstance(value, list):
        return value
    if not isinstance(value, str):
        return None

    candidate: Any = value.strip()
    for _ in range(2):
        if not isinstance(candidate, str) or not candidate:
            return None
        try:
            candidate = json.loads(candidate)
        except json.JSONDecodeError:
            repaired = _repair_unescaped_string_quotes(candidate)
            if repaired is None:
                return None
            try:
                candidate = json.loads(repaired)
            except json.JSONDecodeError:
                return None
        if isinstance(candidate, list):
            return candidate
    return None


def _normalize_questions(questions: list[Any]) -> tuple[list[dict[str, Any]] | None, str | None]:
    if not questions:
        return None, "questions 不能为空"
    if len(questions) > 4:
        return None, "questions 最多支持 4 个"

    normalized: list[dict[str, Any]] = []
    for question_index, raw_question in enumerate(questions, start=1):
        if not isinstance(raw_question, dict):
            return None, f"第 {question_index} 个问题格式不正确"
        question_text = raw_question.get("question")
        if not isinstance(question_text, str) or not question_text.strip():
            return None, f"第 {question_index} 个问题缺少问题文本"
        raw_options = raw_question.get("options", [])
        if not isinstance(raw_options, list):
            return None, f"第 {question_index} 个问题的选项必须是数组"
        if len(raw_options) < 2:
            return None, f"第 {question_index} 个问题至少需要 2 个选项"
        if len(raw_options) > 4:
            return None, f"第 {question_index} 个问题最多支持 4 个选项"

        options: list[dict[str, str]] = []
        for option_index, raw_option in enumerate(raw_options, start=1):
            if isinstance(raw_option, str):
                label = raw_option.strip()
                description = ""
            elif isinstance(raw_option, dict):
                raw_label = raw_option.get("label")
                label = raw_label.strip() if isinstance(raw_label, str) else ""
                raw_description = raw_option.get("description")
                description = raw_description if isinstance(raw_description, str) else ""
            else:
                return None, f"第 {question_index} 个问题的第 {option_index} 个选项格式不正确"
            if not label:
                return None, f"第 {question_index} 个问题的第 {option_index} 个选项缺少标题"
            options.append({"label": label, "description": description})

        normalized.append(
            {
                "question": question_text.strip(),
                "options": options,
                "multiSelect": raw_question.get("multiSelect") is True
                or raw_question.get("multi_select") is True,
            }
        )
    return normalized, None


_PLAN_STEP_STATUSES = {"pending", "in_progress", "completed"}


def _validate_plan_update(arguments: dict[str, Any]) -> str | None:
    unknown_arguments = set(arguments) - {"plan"}
    if unknown_arguments:
        return f"不支持的参数: {', '.join(sorted(unknown_arguments))}"

    plan = arguments.get("plan")
    if not isinstance(plan, list):
        return "plan 必须是数组"

    in_progress_count = 0
    for index, item in enumerate(plan, start=1):
        if not isinstance(item, dict):
            return f"第 {index} 个步骤格式不正确"
        unknown_fields = set(item) - {"step", "status"}
        if unknown_fields:
            return f"第 {index} 个步骤包含不支持的字段: {', '.join(sorted(unknown_fields))}"
        step = item.get("step")
        if not isinstance(step, str) or not step.strip():
            return f"第 {index} 个步骤缺少步骤文本"
        status = item.get("status")
        if not isinstance(status, str) or status not in _PLAN_STEP_STATUSES:
            return f"第 {index} 个步骤的 status 必须是 pending、in_progress 或 completed"
        if status == "in_progress":
            in_progress_count += 1

    if in_progress_count > 1:
        return "同一时间最多只能有一个步骤处于 in_progress 状态"
    return None


class BuiltinToolProvider:
    name = "builtin"

    def __init__(
        self,
        *,
        enable_html_render_tool: bool = False,
        file_system: FileSystem | None = None,
    ) -> None:
        self._enable_html_render_tool = enable_html_render_tool
        self._file_system = file_system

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
                            "description": "必须直接传数组，不要把数组序列化为 JSON 字符串。",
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
                                            "required": ["label"],
                                            "additionalProperties": False,
                                        },
                                    },
                                    "multiSelect": {
                                        "type": "boolean",
                                        "description": "是否允许多选。默认 false（单选）；设为 true 时用户可勾选多个选项。",
                                    },
                                },
                                "required": ["question", "options"],
                                "additionalProperties": False,
                            },
                        },
                    },
                    "required": ["questions"],
                    "additionalProperties": False,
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
            ToolSpec(
                name="update_plan",
                display_name="更新任务进度",
                description=(
                    "更新当前任务的执行清单。提供完整步骤列表；"
                    "每个步骤包含文本和状态，同一时间最多一个步骤正在进行。"
                    "用户转向新任务时，用新任务的步骤整体覆盖，不要保留上一个任务的步骤。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "plan": {
                            "type": "array",
                            "description": "当前完整任务步骤列表。",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "step": {
                                        "type": "string",
                                        "description": "任务步骤文本。",
                                    },
                                    "status": {
                                        "type": "string",
                                        "enum": ["pending", "in_progress", "completed"],
                                        "description": "步骤状态。",
                                    },
                                },
                                "required": ["step", "status"],
                                "additionalProperties": False,
                            },
                        },
                    },
                    "required": ["plan"],
                    "additionalProperties": False,
                },
            ),
        ]
        if self._enable_html_render_tool:
            tools.append(make_html_render_tool_spec())
        return tools

    async def _read_plan(self, context: ToolCallContext) -> str:
        """经运行时文件系统读回 PLAN.yaml。

        workspace_root 是运行时视角的路径：daemon 会话（native namespace）下它
        指向 daemon 机器上的目录，在 host 进程里直接打开要么找不到、要么读到
        本机同名文件。这里统一交给 file_system 路由。

        错误分两类，调用方按类型区分：文件确实不存在抛 ``FileNotFoundError``，
        按"没有计划"处理；运行时不可达、权限不足这类失败原样抛出，必须报成工具
        错误——把它们也说成"没有计划"，用户会被请求确认一份空计划，而这本来是
        重试就能恢复的。docker 与 local provider 都把「文件不存在」归一成
        ``FileNotFoundError``、其余归一成 ``OSError``，这个区分是成立的。
        """
        if self._file_system is None:
            raise FileNotFoundError(PLAN_FILE_NAME)
        resolved = resolve_tool_path(
            PLAN_FILE_NAME,
            user_workspace=context.workspace_root or context.cwd,
            runtime_home=context.runtime_home,
            path_namespace=context.path_namespace,
        )
        with activation_scope(self._file_system, context.session_id):
            result = await self._file_system.read_file(resolved.as_display())
        return result.content

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        local_name = tool_name.removeprefix(f"{self.name}:")

        if local_name == "AskUserQuestion":
            questions = _decode_questions(arguments.get("questions"))
            if questions is None:
                return _builtin_json_error(
                    "questions 必须直接传 JSON 数组，不能传无法解析的字符串",
                    code="invalid_questions",
                )
            normalized_questions, error = _normalize_questions(questions)
            if normalized_questions is None:
                return _builtin_json_error(error or "questions 格式不正确", code="invalid_questions")

            normalized_arguments: dict[str, Any] = {"questions": normalized_questions}
            description = arguments.get("description")
            if isinstance(description, str):
                normalized_arguments["description"] = description
            pause = None
            if context.tool_call_id:
                pause = {
                    "name": "builtin:AskUserQuestion",
                    "arguments": normalized_arguments,
                    "tool_call_id": context.tool_call_id,
                }
            return ToolResult(
                output=json.dumps({"questions": normalized_questions}, ensure_ascii=False),
                pause=pause,
            )

        if local_name == "ExitPlanMode":
            try:
                plan = await self._read_plan(context)
            except FileNotFoundError:
                plan = _PLAN_NOT_FOUND
            except Exception as exc:
                logger.warning("读取 PLAN.yaml 失败", exc_info=True)
                return _builtin_json_error(
                    f"读取计划失败，请稍后重试: {scrub_host_path(str(exc), context.cwd)}",
                    code="plan_read_failed",
                )
            return ToolResult(
                output=json.dumps(
                    {"status": "awaiting_confirmation", "plan": plan},
                    ensure_ascii=False,
                )
            )

        if local_name == "update_plan":
            if context.mode == "planning":
                return _builtin_json_error("update_plan 是执行期任务清单工具，规划模式不可用")
            error = _validate_plan_update(arguments)
            if error is not None:
                return _builtin_json_error(error)
            return ToolResult(output="Plan updated")

        if local_name == HTML_RENDER_TOOL_NAME:
            if not self._enable_html_render_tool:
                return disabled_html_render_tool_result()
            return render_html(arguments)

        return _builtin_json_error(f"未知工具: {tool_name}")
