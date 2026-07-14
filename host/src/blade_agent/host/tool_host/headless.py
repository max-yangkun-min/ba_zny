"""Per-request headless result submission tool."""

from __future__ import annotations

import json
from typing import Any

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
SUBMIT_RESULT_RUNTIME_NAME = "headless:submit_result"
SUBMIT_RESULT_LLM_NAME = "submit_result"
SUBMIT_RESULT_LOCAL_NAME = "submit_result"

HEADLESS_RESULT_DESCRIPTION = (
    "用一句简短自然的话概括任务的最终结果，用于任务卡片展示。"
    "示例：克隆成功、测试失败。"
)


_ERR_MSG_SCHEMA = {
    "type": "string",
    "description": "成功时填写空字符串；无法完成或出错时填写原因。",
}

_DESCRIPTION_SCHEMA = {
    "type": "string",
    "description": HEADLESS_RESULT_DESCRIPTION,
}


def build_submit_result_spec(output_schema: dict[str, Any] | None = None) -> ToolSpec:
    properties: dict[str, Any]
    required: list[str]
    if isinstance(output_schema, dict):
        raw_properties = output_schema.get("properties")
        raw_required = output_schema.get("required")
        properties = dict(raw_properties) if isinstance(raw_properties, dict) else {}
        required = [str(item) for item in raw_required] if isinstance(raw_required, list) else []
    else:
        properties = {
            "result": {
                "type": "string",
                "description": "本次任务的最终文本结果。",
            }
        }
        required = ["result"]

    properties["description"] = _DESCRIPTION_SCHEMA
    properties["err_msg"] = _ERR_MSG_SCHEMA
    if "description" not in required:
        required.append("description")
    if "err_msg" not in required:
        required.append("err_msg")

    return ToolSpec(
        name=SUBMIT_RESULT_LLM_NAME,
        display_name="提交结果",
        description=(
            "提交本次 headless 执行的最终结果。成功完成时 err_msg 必须为空字符串；"
            "无法完成或出错时，把原因写入 err_msg。"
        ),
        parameters={
            "type": "object",
            "properties": properties,
            "required": required,
        },
    )


class SubmitResultToolProvider:
    name = "headless"

    def __init__(self, output_schema: dict[str, Any] | None = None) -> None:
        self._output_schema = output_schema if isinstance(output_schema, dict) else None
        self._spec = build_submit_result_spec(self._output_schema)

    def list_tools(self) -> list[ToolSpec]:
        return [self._spec]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del context
        if tool_name != SUBMIT_RESULT_LOCAL_NAME:
            return _json_error(f"未知工具: {tool_name}")
        error = _validate_arguments(arguments, self._spec.parameters)
        if error is not None:
            return _json_error(error)
        return ToolResult(output=json.dumps({"status": "submitted"}, ensure_ascii=False))


def _validate_arguments(arguments: dict[str, Any], schema: dict[str, Any]) -> str | None:
    properties = schema.get("properties")
    required = schema.get("required")
    if not isinstance(properties, dict):
        properties = {}
    if not isinstance(required, list):
        required = []
    if "err_msg" not in arguments:
        return "submit_result 缺少必填字段: err_msg"
    if not isinstance(arguments["err_msg"], str):
        return "submit_result 字段 err_msg 类型不符合要求: expected string"
    failed_submission = arguments["err_msg"] != ""
    if failed_submission:
        return None
    for field in required:
        if field == "err_msg":
            continue
        if field not in arguments:
            return f"submit_result 缺少必填字段: {field}"
    for field, field_schema in properties.items():
        if field not in arguments or not isinstance(field_schema, dict):
            continue
        expected_type = field_schema.get("type")
        if expected_type is not None and not _matches_json_type(arguments[field], expected_type):
            return f"submit_result 字段 {field} 类型不符合要求: expected {expected_type}"
    return None


def _matches_json_type(value: Any, expected_type: Any) -> bool:
    if isinstance(expected_type, list):
        return any(_matches_json_type(value, item) for item in expected_type)
    if expected_type == "string":
        return isinstance(value, str)
    if expected_type == "number":
        return isinstance(value, int | float) and not isinstance(value, bool)
    if expected_type == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected_type == "boolean":
        return isinstance(value, bool)
    if expected_type == "object":
        return isinstance(value, dict)
    if expected_type == "array":
        return isinstance(value, list)
    if expected_type == "null":
        return value is None
    return True


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)
