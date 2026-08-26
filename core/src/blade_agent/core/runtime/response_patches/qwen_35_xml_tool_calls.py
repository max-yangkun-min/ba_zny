"""修复 qwen3.5 系列把工具调用错误输出为 XML 文本的问题。

背景：
- 正常 OpenAI tool call 应该出现在 assistant message 的 ``tool_calls`` 字段。
- 部分 qwen3.5 模型返回会把工具调用写进 ``content`` 或 ``_reasoning``，形如
  ``<tool_call><function=Write>...``。
- runtime loop 只认标准 ``tool_calls``，因此这里把这种异常 XML 文本转换回
  OpenAI-compatible 的 tool call 结构。

本文件只负责一种具体模型缺陷；新增其它模型修复时，请在同目录新建独立文件，
再到 ``registry.py`` 的显式配置里声明“模型名 -> patch”关系。
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from typing import Any

from .types import ResponsePatchContext

logger = logging.getLogger(__name__)

_LOG_SOURCE_TEXT_LIMIT = 300
_STRUCTURED_PARAMETER_NAMES = frozenset({"edits", "env", "questions", "tags"})

_TOOL_CALL_BLOCK_RE = re.compile(r"<tool_call>\s*([\s\S]*?)\s*</tool_call>", re.IGNORECASE)
_FUNCTION_BLOCK_RE = re.compile(
    r"<function=([A-Za-z_][\w:.-]*)>\s*([\s\S]*?)\s*</function>",
    re.IGNORECASE,
)
_PARAMETER_BLOCK_RE = re.compile(
    r"<parameter=([A-Za-z_][\w:.-]*)>\s*([\s\S]*?)\s*</parameter>",
    re.IGNORECASE,
)


def patch_inline_xml_tool_calls(
    message: dict[str, Any],
    context: ResponsePatchContext,
) -> dict[str, Any]:
    """把 qwen3.5 的 XML 工具调用文本转换成标准 tool_calls。"""
    if message.get("tool_calls"):
        return message

    content_text = _message_text(message.get("content"))
    reasoning_text = _message_text(message.get("_reasoning"))
    # 优先修复 content，因为 content 会被写入历史和前端展示；如果 content 没有
    # XML 工具调用，再检查 reasoning。
    source = "content" if "<tool_call>" in content_text.lower() else "reasoning"
    source_text = content_text if source == "content" else reasoning_text
    if "<tool_call>" not in source_text.lower():
        return message

    parsed, ordered_blocks = _parse_inline_xml_tool_calls(source_text)
    if not parsed:
        return message

    logger.warning(
        "Patched inline XML tool calls from %s for model %s. raw=%s tool_calls=%s",
        source,
        context.model,
        _truncate_log_text(source_text),
        _summarize_tool_calls(parsed),
    )
    patched = dict(message)
    patched["tool_calls"] = parsed
    if "<tool_call>" in content_text.lower():
        # content 中的异常 XML 已经转成 tool_calls，保留会污染历史和用户界面。
        remaining_content = _TOOL_CALL_BLOCK_RE.sub("", content_text).strip()
        patched["content"] = remaining_content
        # content 的字符串形态无法表达工具调用两侧的正文位置。保留 patch
        # 解析时得到的显式顺序，供流式完成事件与历史投影共同消费。
        patched["_blocks"] = ordered_blocks
    return patched


def _message_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            if isinstance(item, dict) and item.get("type") == "text":
                text = item.get("text")
                if isinstance(text, str):
                    parts.append(text)
        return "\n".join(parts)
    return ""


def _parse_inline_xml_tool_calls(
    text: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    tool_calls: list[dict[str, Any]] = []
    ordered_blocks: list[dict[str, Any]] = []
    cursor = 0
    for block_match in _TOOL_CALL_BLOCK_RE.finditer(text):
        leading_text = text[cursor : block_match.start()]
        if leading_text:
            ordered_blocks.append({"type": "text", "text": leading_text})
        block = block_match.group(1)
        for function_match in _FUNCTION_BLOCK_RE.finditer(block):
            name = function_match.group(1).strip()
            body = function_match.group(2)
            arguments = _parse_parameters(body)
            if not name or arguments is None:
                continue
            tool_call = {
                "id": _tool_call_id(name, arguments, len(tool_calls)),
                "type": "function",
                "function": {
                    "name": name,
                    "arguments": json.dumps(arguments, ensure_ascii=False),
                },
            }
            tool_calls.append(tool_call)
            ordered_blocks.append(
                {
                    "type": "tool_call",
                    "id": tool_call["id"],
                    "name": name,
                    "arguments": tool_call["function"]["arguments"],
                }
            )
        cursor = block_match.end()
    trailing_text = text[cursor:]
    if trailing_text:
        ordered_blocks.append({"type": "text", "text": trailing_text})

    # ``patched["content"]`` 对移除 XML 后的完整字符串做 strip；这里只裁掉
    # 整体首尾空白，工具之间的文本空白必须保留，才能与 content 严格对账。
    text_indices = [
        index for index, block in enumerate(ordered_blocks) if block["type"] == "text"
    ]
    if text_indices:
        first_index = text_indices[0]
        last_index = text_indices[-1]
        ordered_blocks[first_index]["text"] = ordered_blocks[first_index]["text"].lstrip()
        ordered_blocks[last_index]["text"] = ordered_blocks[last_index]["text"].rstrip()
        ordered_blocks = [
            block
            for block in ordered_blocks
            if block["type"] != "text" or block["text"]
        ]
    return tool_calls, ordered_blocks


def _parse_parameters(text: str) -> dict[str, Any] | None:
    arguments: dict[str, Any] = {}
    for match in _PARAMETER_BLOCK_RE.finditer(text):
        key = match.group(1).strip()
        value = match.group(2).strip()
        if not key:
            continue
        arguments[key] = _parse_parameter_value(key, value)
    return arguments if arguments else None


def _parse_parameter_value(key: str, value: str) -> Any:
    if key not in _STRUCTURED_PARAMETER_NAMES:
        return value
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        return value
    if isinstance(parsed, list | dict):
        return parsed
    return value


def _truncate_log_text(text: str) -> str:
    if len(text) <= _LOG_SOURCE_TEXT_LIMIT:
        return text
    omitted = len(text) - _LOG_SOURCE_TEXT_LIMIT
    return f"{text[:_LOG_SOURCE_TEXT_LIMIT]}... [truncated {omitted} chars]"


def _summarize_tool_calls(tool_calls: list[dict[str, Any]]) -> list[dict[str, Any]]:
    summary: list[dict[str, Any]] = []
    for tool_call in tool_calls:
        function = tool_call.get("function")
        if not isinstance(function, dict):
            continue
        raw_arguments = function.get("arguments")
        argument_keys: list[str] = []
        if isinstance(raw_arguments, str):
            try:
                arguments = json.loads(raw_arguments)
            except json.JSONDecodeError:
                arguments = None
            if isinstance(arguments, dict):
                argument_keys = list(arguments)
        summary.append(
            {
                "id": tool_call.get("id"),
                "name": function.get("name"),
                "argument_keys": argument_keys,
            }
        )
    return summary


def _tool_call_id(name: str, arguments: dict[str, Any], index: int) -> str:
    payload = json.dumps(
        {"name": name, "arguments": arguments, "index": index},
        ensure_ascii=False,
        sort_keys=True,
    )
    digest = hashlib.sha1(payload.encode("utf-8")).hexdigest()[:16]
    return f"inline_xml_{digest}"
