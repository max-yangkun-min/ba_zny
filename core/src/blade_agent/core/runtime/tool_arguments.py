"""Pure tolerant argument parsing shared by retained host services."""
from __future__ import annotations

import json
import logging
import re
from typing import Any
from .types import ToolResult

logger = logging.getLogger(__name__)
_MARKDOWN_CODE_BLOCK_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)

def _extract_json_from_markdown(text: str) -> str:
    for match in _MARKDOWN_CODE_BLOCK_RE.finditer(text):
        candidate = match.group(1).strip()
        if candidate.startswith("{") or candidate.startswith("["):
            return candidate
    return text

def _extract_json_from_wrapped_text(text: str) -> str:
    stripped = text.strip()
    if stripped.startswith("{") or stripped.startswith("["):
        return stripped

    start = min(
        (index for index in (stripped.find("{"), stripped.find("[")) if index >= 0),
        default=-1,
    )
    if start < 0:
        return stripped

    stack: list[str] = []
    in_string = False
    escape = False
    pairs = {"{": "}", "[": "]"}

    for index in range(start, len(stripped)):
        char = stripped[index]
        if in_string:
            if escape:
                escape = False
            elif char == "\\":
                escape = True
            elif char == '"':
                in_string = False
            continue

        if char == '"':
            in_string = True
            continue
        if char in pairs:
            stack.append(pairs[char])
            continue
        if char in {"}", "]"}:
            if not stack or stack.pop() != char:
                return stripped[start:]
            if not stack:
                return stripped[start : index + 1]

    return stripped[start:]

def _try_repair_truncated_json(text: str) -> str | None:
    stripped = text.rstrip()
    if not stripped or stripped[-1] in {":", ",", "{", "["}:
        return None

    stack: list[str] = []
    in_string = False
    escape = False

    for char in stripped:
        if in_string:
            if escape:
                escape = False
            elif char == "\\":
                escape = True
            elif char == '"':
                in_string = False
            continue

        if char == '"':
            in_string = True
        elif char == "{":
            stack.append("}")
        elif char == "[":
            stack.append("]")
        elif char in {"}", "]"}:
            if not stack or stack.pop() != char:
                return None

    if escape:
        return None

    suffix: list[str] = []
    if in_string:
        suffix.append('"')
    if stack:
        suffix.extend(reversed(stack))
    if not suffix:
        return None

    candidate = stripped + "".join(suffix)
    try:
        json.loads(candidate)
    except json.JSONDecodeError:
        return None
    return candidate

def _parse_arguments(raw_arguments: Any, *, tool_name: str) -> dict[str, Any] | ToolResult:
    if isinstance(raw_arguments, dict):
        return dict(raw_arguments)
    if raw_arguments is None:
        return {}
    if isinstance(raw_arguments, str):
        text = raw_arguments.strip()
        if not text:
            return {}
        text = _extract_json_from_markdown(text)
        extracted = _extract_json_from_wrapped_text(text)
        if extracted != text:
            logger.info(
                "Extracted embedded JSON payload for tool '%s' arguments",
                tool_name,
            )
            text = extracted
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            if exc.pos >= int(len(text) * 0.8):
                logger.info(
                    "Attempting truncated JSON repair for tool '%s' arguments",
                    tool_name,
                )
                repaired = _try_repair_truncated_json(text)
                if repaired is not None:
                    logger.info(
                        "Repaired truncated JSON for tool '%s' arguments",
                        tool_name,
                    )
                    try:
                        parsed = json.loads(repaired)
                    except json.JSONDecodeError:
                        return _error_result(
                            f"Invalid arguments for tool '{tool_name}': {exc.msg}"
                        )
                else:
                    logger.warning(
                        "Failed truncated JSON repair for tool '%s' arguments",
                        tool_name,
                    )
                    return _error_result(
                        f"Invalid arguments for tool '{tool_name}': {exc.msg}"
                    )
            else:
                return _error_result(
                    f"Invalid arguments for tool '{tool_name}': {exc.msg}"
                )
        if isinstance(parsed, dict):
            return parsed
        return _error_result(
            f"Invalid arguments for tool '{tool_name}': expected a JSON object"
        )
    return _error_result(
        f"Invalid arguments for tool '{tool_name}': expected a JSON object"
    )

def parse_tool_arguments(
    raw_arguments: Any,
    *,
    tool_name: str,
) -> dict[str, Any] | None:
    """Best-effort parse of LLM tool-call arguments, for callers outside the loop.

    Same tolerance as the agent loop (markdown fences, wrapping prose, tail
    truncation); returns None instead of a ToolResult when nothing usable is left.
    """
    parsed = _parse_arguments(raw_arguments, tool_name=tool_name)
    return parsed if isinstance(parsed, dict) else None

def _error_result(message: str) -> ToolResult:
    return ToolResult(
        output=json.dumps({"error": message}, ensure_ascii=False),
        is_error=True,
    )
