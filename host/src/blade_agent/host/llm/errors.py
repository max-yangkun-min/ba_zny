"""LLM failure types and provider error normalization.

Providers word the same failure very differently, so the agent loop must not
have to pattern-match raw strings: everything is normalized here.
"""

from __future__ import annotations

import json
import re
import unicodedata
from typing import TYPE_CHECKING, Any

import httpx
from openai import APIConnectionError, APIError, APITimeoutError

if TYPE_CHECKING:
    from .config import LLMProfile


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
        message = _user_message(
            self.category, self.status_code, self.provider_message,
            auth_mode=self.auth_mode,
        )
        if self.category in {"authentication", "billing", "model_not_found", "rate_limit", "upstream_unavailable"}:
            model = safe_error_summary(self.model)
            if model:
                return f"{message}（模型 {model}）"
        return message


_MESSAGES = {
    "authentication": "模型服务身份验证失败，请稍后重试；若持续失败，请联系管理员检查服务。",
    "billing": "当前模型服务余额不足，请联系管理员补充余额或切换其他模型。",
    "blade_agent_required": "模型网关未识别当前 Blade Agent 版本，请联系管理员检查部署版本或网关配置。",
    "capability_required": "当前账号尚未开通此模型，请联系管理员或切换其他模型。",
    "forbidden": "模型服务拒绝访问，请检查模型权限或联系管理员。",
    "model_transitioning": "模型正在切换，请稍后重试。",
    "capability_unavailable": "当前模型能力暂时不可用，请稍后重试或切换其他模型。",
    "billing_unavailable": "模型计费服务暂时不可用，请稍后重试。",
    "content_filter": "请求未通过模型服务的内容审核，请调整内容后重试。",
    "model_not_found": "当前模型未开放或不存在，请重新选择可用模型。",
    "resource_not_found": "未找到模型服务接口或资源，请检查服务地址。",
    "rate_limit": "当前模型请求过于频繁，请稍后重试。",
    "upstream_unavailable": "模型服务暂时不可用，请稍后重试或切换其他模型。",
    "timeout": "模型服务请求超时，请稍后重试。",
    "connection": "无法连接模型服务，请检查网络或服务状态后重试。",
    "payload_too_large": "请求内容或附件过大，请缩减内容后重试。",
}


def _user_message(
    category: str, status: int | None, message: str, *,
    auth_mode: str | None,
) -> str:
    if category == "authentication" and auth_mode == "personal_key":
        return "模型服务身份验证失败，请检查个人模型的密钥和服务配置。"
    if category == "authentication" and auth_mode in {"fixed_key", "none"}:
        return "模型服务身份验证失败，请联系管理员检查模型密钥和服务状态。"
    if category == "billing" and auth_mode == "personal_key":
        return "个人模型账户余额或额度不足，请前往模型服务商查看余额或切换其他模型。"
    if category in _MESSAGES:
        return _MESSAGES[category]
    if status is None:
        return "模型服务返回了未识别的错误，请稍后重试。"
    summary = safe_error_summary(message)
    prefix = f"模型服务返回错误（HTTP {status}）"
    return f"{prefix}：{summary}" if summary else prefix


# Drop diagnostic or credential-bearing messages entirely. Upstream providers
# may put sensitive data in either a structured message or a plain-text body.
_UNSAFE_SUMMARY = re.compile(
    r"""(?ix)
    [<>{}] | & (?: lt | gt | \# ) | \\[nrt]
    | \b (?:bearer|basic\s+[A-Za-z0-9+/=]+|cookie|set-cookie|authorization|traceback|stack[ _-]*trace|exceptiongroup|goroutine\s+\d+|panic:) \b
    | \b (?:[\w-]*(?:token|api[-_]?key|[-_]key|password|secret)|api\s+key|key) \b
      \s* ["']? \s* [:=]
    | \b (?:sk|rk|pk|secret|token|password|api[-_]key)[-_][\w-]+ | \b (?:gh[pousr]_|github_pat_|AKIA)[\w-]+
    | [A-Za-z0-9+/=_-]{28,}
    | \b[a-z][a-z0-9+.-]*:// | (?<![\w.~%-])[\w.~%-]+[/\\][\w.~%-]+
    | (?:^|[\s(:="'])[/\\]\S | [a-z]:[/\\] | %(?:2f|3a|40|5c)
    | \b(?:localhost|[\w-]+\.(?:internal|local|lan|svc|cluster\.local))\b
    | \b(?:\d{1,3}\.){3}\d{1,3}\b | \b[\da-f]{0,4}:[\da-f:]+:[\da-f:]*\b
    | (?<![\w.-])[\w.-]+(?:\.[a-z]{2,}\b|:\d{2,5}\b|@[\w.-]+)
    | \bfile\s+["'] | \bat\s+\S+\s*\(
    """
)


def safe_error_summary(message: object) -> str:
    if not isinstance(message, str) or len(message) > 4096:
        return ""
    if any(unicodedata.category(char).startswith("C") for char in message):
        return ""
    if _UNSAFE_SUMMARY.search(message):
        return ""
    return " ".join(message.split())[:160]


def extract_http_error(body: Any) -> tuple[dict[str, Any], str]:
    if isinstance(body, str):
        body = body.strip()
        if body.startswith("<"):
            return {}, ""
        try:
            decoded = json.loads(body)
        except (ValueError, RecursionError):
            return {}, body
        if isinstance(decoded, dict):
            return extract_http_error(decoded)
        return {}, decoded.strip() if isinstance(decoded, str) else ""
    if not isinstance(body, dict):
        return {}, ""
    nested = body.get("error")
    fields = (
        {**body, **{key: value for key, value in nested.items() if value}}
        if isinstance(nested, dict) else body
    )
    for value in (nested, fields.get("message"), fields.get("detail"), body.get("message"), body.get("detail")):
        if isinstance(value, str) and value.strip():
            return fields, value.strip()
    return fields, ""


def _http_category(status: int, fields: dict[str, Any], message: str) -> tuple[str, bool]:
    codes = {str(fields.get(key) or "").lower() for key in ("code", "type")}
    lowered = (" ".join(sorted(codes)) + " " + message).lower()
    if "blade_agent_required" in codes or (
        status in {200, 400, 403, 422} and "blade agent x-title" in lowered
    ):
        return "blade_agent_required", False
    if status == 402 or status in {200, 400, 403, 422, 429} and (
        any(hint in lowered for hint in (
            "insufficient_quota", "insufficient_balance", "billing_hard_limit_reached", "accountoverdueerror", "arrearage",
            "credit balance is too low", "insufficient balance", "insufficient user balance",
            "not enough balance", "余额不足", "欠费", "额度不足",
        )) or "quota" in lowered and "exceed" in lowered
    ):
        return "billing", False
    if any(hint in lowered for hint in ("content_filter", "data_inspection_failed")):
        return "content_filter", False
    if status in {200, 400, 422, 503}:
        for code in ("model_transitioning", "capability_unavailable", "billing_unavailable"):
            if code in codes:
                return code, True
    if status == 408:
        return "timeout", True
    if status == 413:
        return "payload_too_large", False
    if 500 <= status < 600:
        if (
            not message and not fields
            or not fields and status in {502, 503, 504}
            or any(hint in lowered for hint in (
                "overloaded", "service_unavailable", "auth_unavailable",
                "authentication_error", "context_length_exceeded",
            ))
        ):
            return "upstream_unavailable", True
        return "unknown", True
    if codes & {"capability_required", "permission_denied"} and status in {200, 400, 403, 422}:
        return "capability_required", False
    if status == 401 or any(hint in lowered for hint in (
        "authentication", "unauthorized", "invalid_api_key", "invalid api key",
    )):
        return "authentication", False
    if status == 403 or status in {200, 400, 422} and any(
        hint in lowered for hint in ("permission denied", "access denied", "forbidden")
    ):
        return "forbidden", False
    if "model_not_found" in lowered or "model not found" in lowered:
        return "model_not_found", False
    if status == 404:
        return "resource_not_found", False
    if status == 429 or any(hint in lowered for hint in ("rate_limit", "rate limit", "cooldown")):
        return "rate_limit", True
    return "unknown", status == 409


def http_error_category(status_code: int, body_or_text: Any) -> str:
    fields, message = extract_http_error(body_or_text)
    return _http_category(status_code, fields, message)[0]


def safe_http_error_message(
    status_code: int, body_or_text: Any, *,
    auth_mode: str | None = None, model: str | None = None,
) -> str:
    fields, message = extract_http_error(body_or_text)
    category, _ = _http_category(status_code, fields, message)
    return _user_message(category, status_code, message, auth_mode=auth_mode)


def normalize_provider_error(
    exc: Exception, *, model: str | None = None, auth_mode: str | None = None
) -> ProviderLLMError | None:
    """Convert OpenAI/httpx failures to stable categories; return None if unrelated."""
    if isinstance(exc, LLMError):
        return None
    status, fields, message = _extract_error_details(exc)
    if status is not None:
        category, retryable = _http_category(status, fields, message)
    elif isinstance(exc, (httpx.TimeoutException, APITimeoutError)):
        category, retryable = "timeout", True
    elif isinstance(exc, (httpx.RequestError, APIConnectionError)):
        category, retryable = "connection", True
    elif isinstance(exc, APIError) and exc.body is not None:
        # The SDK reports an SSE error frame without an HTTP status.
        status = 200
        category, retryable = _http_category(status, fields, message)
    else:
        return None
    return ProviderLLMError(
        category, message, status_code=status, retryable=retryable,
        model=model, auth_mode=auth_mode,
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
        or "image_input_unsupported" in lowered
        or "unsupported_image_input" in lowered
        or "does not support image input" in lowered
        or any(kind in lowered for kind in ("image input", "image_url", "图片输入"))
        and any(hint in lowered for hint in ("not support", "unsupported", "不支持"))
    )


def _raise_if_image_input_unsupported(exc: Exception, profile: LLMProfile) -> None:
    status_code, fields, message = _extract_error_details(exc)
    if (
        status_code in {400, 404}
        and _http_category(status_code, fields, message)[0] != "billing"
        and _message_indicates_image_input_unsupported(f"{fields.get('code')} {fields.get('type')} {message}")
    ):
        from .model_capabilities import mark_model_text_only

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
    if isinstance(response, httpx.Response):
        try:
            body = response.text or body
        except httpx.ResponseNotRead:
            pass

    fields, message = extract_http_error(body)
    if not message and body is None and response is None:
        message = str(exc)
    return status_code if isinstance(status_code, int) else None, fields, message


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
    if status_code == 400 and _http_category(status_code, error, message)[0] == "billing":
        return
    if (
        (status_code == 400 and code_matches)
        or (invalid_request and code_matches)
        or (status_code == 400 and message_matches)
    ):
        raise ContextLengthExceeded("对话超出当前模型上下文上限，请精简内容或切换其他模型。") from exc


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
    status, fields, message = _extract_error_details(error)
    if status is None:
        return None
    codes = {str(fields.get(key) or "").lower() for key in ("code", "type")}
    if (status in {400, 413} and "context_length_exceeded" in codes) or (
        status == 400 and _message_indicates_context_overflow(message)
    ):
        return "context_length_exceeded", False
    category, retryable = _http_category(status, fields, message)
    return ("invalid_request" if category == "unknown" and not retryable else category), retryable
