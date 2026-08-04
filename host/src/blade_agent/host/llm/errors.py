"""LLM failure types and provider error normalization.

Providers word the same failure very differently, so the agent loop must not
have to pattern-match raw strings: everything is normalized here.
"""

from __future__ import annotations

from typing import Any

from .config import LLMProfile
from .model_capabilities import mark_model_text_only

class EmptyResponseError(RuntimeError):
    """LLM 返回了空响应（无文本内容也无工具调用）。"""


class LLMError(RuntimeError):
    """Base error for host-side LLM failures."""


class IncompleteStreamError(LLMError):
    """LLM stream ended before the provider supplied a finish reason."""


class ContextLengthExceeded(LLMError):
    """Raised when the upstream model rejects a request for exceeding context limits."""


class ImageInputUnsupported(LLMError):
    """Raised when the upstream model rejects image input."""


def _message_indicates_image_input_unsupported(message: str) -> bool:
    lowered = message.lower()
    return (
        "no endpoints found that support image input" in lowered
        or "does not support image input" in lowered
        or "image input" in lowered and "not support" in lowered
    )


def _raise_if_image_input_unsupported(exc: Exception, profile: LLMProfile) -> None:
    status_code, _error, message = _extract_error_details(exc)
    if status_code in {400, 404} and _message_indicates_image_input_unsupported(message):
        mark_model_text_only(profile.api_base, profile.model)
        raise ImageInputUnsupported(
            f"当前模型 {profile.model} 不支持图片输入，已改为按文本模型处理。"
            "请切换支持图片的模型，或移除图片后重试。"
        ) from exc


def _extract_error_details(exc: Exception) -> tuple[int | None, dict[str, Any], str]:
    status_code = getattr(exc, "status_code", None)
    response = getattr(exc, "response", None)
    if not isinstance(status_code, int) and response is not None:
        response_status = getattr(response, "status_code", None)
        if isinstance(response_status, int):
            status_code = response_status

    body = getattr(exc, "body", None)
    if body is None and response is not None:
        try:
            body = response.json()
        except Exception:
            body = None

    error: dict[str, Any] = {}
    if isinstance(body, dict):
        candidate = body.get("error")
        if isinstance(candidate, dict):
            error = candidate

    message = error.get("message")
    if not isinstance(message, str) or not message.strip():
        message = str(exc)
    return status_code if isinstance(status_code, int) else None, error, message


def _message_indicates_context_overflow(message: str) -> bool:
    normalized = message.lower()
    if any(
        keyword in normalized
        for keyword in (
            "context length",
            "maximum context length",
            "context_length_exceeded",
        )
    ):
        return True
    return "too long" in normalized and any(
        hint in normalized for hint in ("token", "context", "prompt", "message", "messages")
    )


# 400 报错 → 可能相关的探针项。把排查从翻日志变成看结论。
_PROBE_HINTS: tuple[tuple[tuple[str, ...], str], ...] = (
    (("max_completion_tokens", "max_tokens"), "max_tokens 字段名（探针「max_tokens 字段名」）"),
    (("tool_choice",), "tool_choice 是否被接受（探针「工具调用」）"),
    (("reasoning_content", "reasoning", "thinking"), "思考参数与推理回放（探针「思考请求格式」「工具续轮回放」）"),
    (("tool_call_id", "tool_calls"), "工具调用配对与 id 规则（探针「工具续轮回放」）"),
    (("image", "image_url"), "图片输入支持（探针「图片输入」）"),
    (("developer",), "system / developer 角色差异"),
)


def probe_hint_for_error(message: str) -> str:
    """Point at the probe that would have caught this rejection."""
    lowered = message.lower()
    hints = [
        hint
        for keywords, hint in _PROBE_HINTS
        if any(keyword in lowered for keyword in keywords)
    ]
    if not hints:
        return ""
    return "可能与以下配置有关：" + "；".join(hints) + "。建议对该模型重新运行自动测试。"


def _raise_if_context_length_exceeded(exc: Exception) -> None:
    status_code, error, message = _extract_error_details(exc)
    code = error.get("code")
    error_type = error.get("type")
    code_matches = isinstance(code, str) and code.lower() == "context_length_exceeded"
    invalid_request = (
        isinstance(error_type, str) and error_type.lower() == "invalid_request_error"
    )
    message_matches = _message_indicates_context_overflow(message)
    if (
        (status_code == 400 and code_matches)
        or (invalid_request and code_matches)
        or (status_code == 400 and message_matches)
    ):
        raise ContextLengthExceeded(message) from exc
