"""LLM failure types and provider error normalization.

Providers word the same failure very differently, so the agent loop must not
have to pattern-match raw strings: everything is normalized here.
"""

from __future__ import annotations

from typing import Any

import httpx
from openai import APIConnectionError, APIStatusError

from .config import LLMProfile
from .model_capabilities import mark_model_text_only

class EmptyResponseError(RuntimeError):
    """LLM 返回了空响应（无文本内容也无工具调用）。"""


class LLMError(RuntimeError):
    """Base error for host-side LLM failures."""


class ProviderLLMError(LLMError):
    """Normalized provider failure with a stable category and user guidance."""

    def __init__(
        self,
        category: str,
        message: str,
        *,
        status_code: int | None = None,
        retryable: bool = False,
        model: str | None = None,
        auth_mode: str | None = None,
    ) -> None:
        self.category = category
        self.status_code = status_code
        self.retryable = retryable
        self.provider_message = message
        self.model = model
        self.auth_mode = auth_mode
        super().__init__(self.user_message)

    @property
    def user_message(self) -> str:
        model = f"（模型 {self.model}）" if self.model else ""
        messages = {
            "authentication": "模型服务身份验证失败，请稍后重试；若持续失败，请联系管理员检查服务。",
            "billing": "当前模型服务余额不足，请联系管理员补充余额或切换其他模型。",
            "model_not_found": "当前模型未开放或不存在，请重新选择可用模型。",
            "rate_limit": "当前模型请求过于频繁，请稍后重试。",
            "upstream_unavailable": "模型服务暂时不可用，请稍后重试或切换其他模型。",
            "connection": "无法连接模型服务，请检查网络或服务状态后重试。",
            "invalid_request": "模型服务拒绝了当前请求，请检查模型配置后重试。",
            "unknown": "模型服务返回了未识别的错误，请稍后重试。",
        }
        if self.category == "authentication" and self.auth_mode in {"fixed_key", "none"}:
            return "模型服务身份验证失败，请联系管理员检查模型密钥和服务状态。" + model
        return messages.get(self.category, messages["unknown"]) + model


def normalize_provider_error(
    exc: Exception, *, model: str | None = None, auth_mode: str | None = None
) -> ProviderLLMError | None:
    """Convert OpenAI/httpx failures to stable categories; return None if unrelated."""
    if isinstance(exc, LLMError):
        return None
    status_code, error, message = _extract_error_details(exc)
    lowered = message.lower()
    code = str(error.get("code") or error.get("type") or "").lower()
    if status_code is not None and status_code >= 500:
        category, retryable = "upstream_unavailable", True
    elif status_code != 400 and code == "context_length_exceeded":
        return None
    elif status_code == 401 or "authentication" in code or "unauthorized" in lowered:
        category, retryable = "authentication", False
    elif status_code == 402 or "insufficient balance" in lowered or "quota" in lowered and "exceed" in lowered:
        category, retryable = "billing", False
    elif status_code == 404 or "model_not_found" in code or "model not found" in lowered:
        category, retryable = "model_not_found", False
    elif status_code == 429 or "rate limit" in lowered or "cooldown" in lowered:
        category, retryable = "rate_limit", True
    elif isinstance(exc, (httpx.RequestError, APIConnectionError)):
        category, retryable = "connection", True
    elif status_code == 400:
        return None
    elif status_code is None and not isinstance(exc, LLMError):
        return None
    else:
        return None
    return ProviderLLMError(
        category,
        message,
        status_code=status_code,
        retryable=retryable,
        model=model,
        auth_mode=auth_mode,
    )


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
            "exceeds the context limit",
        )
    ):
        return True
    return "too long" in normalized and any(
        hint in normalized for hint in ("token", "context", "prompt", "message", "messages")
    )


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


def classify_finalization_llm_error(error: Exception) -> tuple[str, bool] | None:
    """Map expected LLM semantic/provider/stream failures to (category, retryable)."""
    if isinstance(error, ProviderLLMError):
        return error.category, error.retryable
    if isinstance(error, ContextLengthExceeded):
        return "context_length_exceeded", False
    if isinstance(error, ImageInputUnsupported):
        return "image_input_unsupported", False
    if isinstance(error, IncompleteStreamError):
        return "incomplete_stream", True
    if isinstance(error, EmptyResponseError):
        return "empty_response", True
    if isinstance(error, APIStatusError):
        status_code, err_payload, message = _extract_error_details(error)
        code = str(err_payload.get("code") or err_payload.get("type") or "").lower()
        if (
            status_code == 413
            or code == "context_length_exceeded"
            or _message_indicates_context_overflow(message)
        ):
            return "context_length_exceeded", False
        if status_code in {401, 403}:
            return "authentication", False
        if status_code == 402:
            return "billing", False
        if status_code == 404:
            return "model_not_found", False
        if status_code == 429:
            return "rate_limit", True
        if status_code is not None and 400 <= status_code < 500 and status_code not in {408, 409}:
            return "invalid_request", False
        if status_code is not None and (status_code >= 500 or status_code in {408, 409}):
            return "upstream_unavailable", True
    return None
