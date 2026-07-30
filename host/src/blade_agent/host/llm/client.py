"""Stateless OpenAI-compatible LLM client."""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import replace
from typing import Any

import httpx
from PIL import Image
from openai import AsyncOpenAI, AsyncStream
from openai.types import CompletionUsage
from openai.types.chat import ChatCompletionMessage
from openai.types.chat.chat_completion_chunk import (
    ChoiceDeltaToolCall,
    ChoiceDeltaToolCallFunction,
)

from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.runtime.types import LLMRequestConfig

from .compat import OpenAICompat, resolve_compat
from .config import LLMProfile, USER_ID_HEADER, get_ssl_verify
from .model_capabilities import (
    fetch_model_capabilities,
    is_model_marked_text_only,
    mark_model_text_only,
)

logger = logging.getLogger(__name__)


class _DictChatCompletionStream(AsyncStream[dict[str, Any]]):
    """OpenAI SSE stream without per-chunk Pydantic model construction."""


async def _capture_provider_http_request(request: httpx.Request) -> None:
    try:
        body = json.loads(request.content)
    except (json.JSONDecodeError, UnicodeDecodeError, httpx.RequestNotRead):
        return
    if not isinstance(body, dict):
        return
    from .payload_log import capture_final_request

    safe_url = request.url.copy_with(
        username=None,
        password=None,
        query=None,
        fragment=None,
    )
    capture_final_request(body, str(safe_url))


async def _strip_provider_auth_header(request: httpx.Request) -> None:
    request.headers.pop("Authorization", None)


async def _capture_provider_http_response(response: httpx.Response) -> None:
    if not response.is_error:
        return
    from .payload_log import capture_provider_response

    capture_provider_response(None, f"HTTP {response.status_code}")


@asynccontextmanager
async def _chat_completion_stream(
    client: AsyncOpenAI,
    kwargs: dict[str, Any],
    request_options: dict[str, Any],
) -> AsyncIterator[Any]:
    body = dict(kwargs)
    extra_body = request_options.get("extra_body")
    if isinstance(extra_body, dict):
        body.update(extra_body)
    direct_post = getattr(client, "post", None)
    if callable(direct_post):
        # ``chat.completions.create`` recursively transforms the complete
        # messages/tools tree against OpenAI's TypedDict schema on every turn.
        # BA already builds a provider-compatible JSON body, so that traversal
        # is pure duplicate work and becomes an event-loop hotspot as history
        # grows.  Keep the SDK transport/error/SSE implementation, but post the
        # prepared body directly.
        stream = await direct_post(
            "/chat/completions",
            cast_to=dict,
            body=body,
            stream=True,
            stream_cls=_DictChatCompletionStream,
        )
        try:
            yield stream
        finally:
            await stream.close()
        return

    completions = client.chat.completions
    streaming_response = getattr(completions, "with_streaming_response", None)
    if streaming_response is None:
        # Lightweight test doubles and third-party SDK shims may expose only create().
        yield await completions.create(
            **kwargs,
            extra_body=request_options.get("extra_body"),
        )
        return

    async with streaming_response.create(
        **kwargs,
        extra_body=request_options.get("extra_body"),
    ) as response:
        yield await response.parse(to=_DictChatCompletionStream)


def _stream_field(value: Any, field: str, default: Any = None) -> Any:
    if isinstance(value, dict):
        return value.get(field, default)
    return getattr(value, field, default)


class EmptyResponseError(RuntimeError):
    """LLM 返回了空响应（无文本内容也无工具调用）。"""


class LLMError(RuntimeError):
    """Base error for host-side LLM failures."""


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


def _extract_reasoning(delta: Any, compat: OpenAICompat) -> str | None:
    for field in compat.reasoning_fields:
        if text := _stream_field(delta, field):
            return str(text)
    extra = _stream_field(delta, "model_extra", {}) or {}
    for field in compat.reasoning_fields:
        if text := extra.get(field):
            return str(text)
    return None


def _extract_reasoning_details(
    delta: Any,
    compat: OpenAICompat,
) -> list[dict[str, Any]]:
    containers = [delta, _stream_field(delta, "model_extra", {}) or {}]
    for container in containers:
        for field in compat.reasoning_details_fields:
            raw_details = _stream_field(container, field)
            if not isinstance(raw_details, list):
                continue
            details: list[dict[str, Any]] = []
            for item in raw_details:
                if isinstance(item, dict):
                    details.append(dict(item))
                elif hasattr(item, "model_dump"):
                    dumped = item.model_dump(exclude_none=True)
                    if isinstance(dumped, dict):
                        details.append(dumped)
            if details:
                return details
    return []


def _reasoning_text_from_details(details: list[dict[str, Any]]) -> str:
    parts: list[str] = []
    for detail in details:
        detail_type = detail.get("type")
        value = (
            detail.get("text")
            if detail_type == "reasoning.text"
            else detail.get("summary")
            if detail_type == "reasoning.summary"
            else None
        )
        if isinstance(value, str) and value:
            parts.append(value)
    return "".join(parts)


_IMAGE_MAX_DIMENSION = 1280
_IMAGE_PART_TYPES = frozenset({"image_url", "image"})
_IMAGE_PART_INDICES_FIELD = "_image_part_indices"


def _sanitize_tool_call_arguments_for_replay(message: dict[str, Any]) -> dict[str, Any]:
    if message.get("role") != "assistant":
        return message
    tool_calls = message.get("tool_calls")
    if not isinstance(tool_calls, list):
        return message

    sanitized_calls: list[Any] = []
    changed = False
    for tool_call in tool_calls:
        if not isinstance(tool_call, dict):
            sanitized_calls.append(tool_call)
            continue
        function = tool_call.get("function")
        if not isinstance(function, dict):
            sanitized_calls.append(tool_call)
            continue
        arguments = function.get("arguments")
        if isinstance(arguments, dict):
            next_function = dict(function)
            next_function["arguments"] = json.dumps(arguments, ensure_ascii=False)
            sanitized_calls.append({**tool_call, "function": next_function})
            changed = True
            continue
        if not isinstance(arguments, str):
            sanitized_calls.append(tool_call)
            continue
        try:
            json.loads(arguments or "{}")
        except json.JSONDecodeError as exc:
            next_function = dict(function)
            next_function["arguments"] = json.dumps(
                {
                    "error": (
                        f"你的工具调用参数 JSON 格式错误（{exc.msg}），"
                        "无法解析。为保证会话可用，系统已自动将原始参数保存在 "
                        "original_malformed_arguments 字段中。请检查并重新发起正确的工具调用。"
                    ),
                    "original_malformed_arguments": arguments,
                },
                ensure_ascii=False,
            )
            sanitized_calls.append({**tool_call, "function": next_function})
            changed = True
            continue
        sanitized_calls.append(tool_call)

    if not changed:
        return message
    return {**message, "tool_calls": sanitized_calls}


def _compress_image_part(part: dict[str, Any]) -> dict[str, Any]:
    """压缩 image_url 中的 base64 图片，缩放到合理尺寸以节省 tokens。"""
    if part.get("type") != "image_url":
        return part
    url = (part.get("image_url") or {}).get("url", "")
    if not url.startswith("data:"):
        return part
    try:
        _, encoded = url.split(",", 1)
        raw = base64.b64decode(encoded)
        img = Image.open(io.BytesIO(raw))
        w, h = img.size
        if w <= _IMAGE_MAX_DIMENSION and h <= _IMAGE_MAX_DIMENSION:
            return part
        scale = _IMAGE_MAX_DIMENSION / max(w, h)
        img = img.resize((round(w * scale), round(h * scale)), Image.LANCZOS)
        buf = io.BytesIO()
        if img.mode in ("RGBA", "LA", "PA"):
            img.save(buf, format="PNG", optimize=True)
            mime_type = "image/png"
        else:
            if img.mode != "RGB":
                img = img.convert("RGB")
            img.save(buf, format="JPEG", quality=85)
            mime_type = "image/jpeg"
        new_encoded = base64.b64encode(buf.getvalue()).decode("ascii")
        return {
            "type": "image_url",
            "image_url": {"url": f"data:{mime_type};base64,{new_encoded}"},
        }
    except Exception:
        return part


def _compress_message_images(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """遍历所有消息，压缩其中的 base64 图片。"""
    result: list[dict[str, Any]] = []
    for message in messages:
        content = message.get("content")
        if not isinstance(content, list):
            result.append(message)
            continue
        new_content = [
            _compress_image_part(part) if isinstance(part, dict) else part
            for part in content
        ]
        result.append({**message, "content": new_content})
    return result


def _strip_images(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for message in messages:
        content = message.get("content")
        if not isinstance(content, list):
            result.append(message)
            continue
        image_indices = _valid_image_part_indices(message, content)
        if image_indices is None:
            filtered = [
                part
                for part in content
                if not _is_image_part(part)
            ]
        else:
            filtered = [
                part
                for index, part in enumerate(content)
                if index not in image_indices
            ]
        if not filtered:
            result.append(
                {
                    **message,
                    "content": "[image removed: model does not support vision]",
                }
            )
        elif len(filtered) != len(content):
            result.append({**message, "content": filtered})
        else:
            result.append(message)
    return result


def _is_image_part(part: Any) -> bool:
    return isinstance(part, dict) and part.get("type") in _IMAGE_PART_TYPES


def _valid_image_part_indices(
    message: dict[str, Any],
    content: list[Any],
) -> set[int] | None:
    raw_indices = message.get(_IMAGE_PART_INDICES_FIELD)
    if not isinstance(raw_indices, list):
        return None

    indices: set[int] = set()
    for item in raw_indices:
        if not isinstance(item, int):
            return None
        if item < 0 or item >= len(content):
            return None
        if not _is_image_part(content[item]):
            return None
        indices.add(item)
    return indices if indices else None


def _prepare_messages_for_request(
    messages: list[dict[str, Any]],
    compat: OpenAICompat,
) -> list[dict[str, Any]]:
    prepared = [dict(message) for message in messages]
    if not compat.supports_image_input:
        prepared = _strip_images(prepared)
    else:
        prepared = _compress_message_images(prepared)

    result: list[dict[str, Any]] = []
    pending_tool_images: list[dict[str, Any]] = []

    def _flush_pending_tool_images() -> None:
        if not pending_tool_images:
            return
        result.append({
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": (
                        "<system-reminder>\n"
                        "<tool-observation>\n"
                        "以下图片来自上一条工具调用结果，不是用户的新请求。\n"
                        "请把它当作当前任务的观察材料，继续完成当前任务，不要重新开始。\n"
                        "</tool-observation>\n"
                        "</system-reminder>"
                    ),
                },
                *pending_tool_images,
            ],
        })
        pending_tool_images.clear()

    for message in prepared:
        if pending_tool_images and message.get("role") != "tool":
            _flush_pending_tool_images()
        converted = dict(message)
        if message.get("role") == "assistant" and compat.requires_reasoning_replay:
            reasoning = message.get("_reasoning") or message.get("reasoning")
            reasoning_details = message.get("_reasoning_details") or message.get(
                "reasoning_details"
            )
            has_reasoning_details = (
                compat.replay_reasoning_details
                and isinstance(reasoning_details, list)
                and bool(reasoning_details)
            )
            if has_reasoning_details:
                # 加密/签名块必须保持原始顺序和内容，不能由可读文本重新构造。
                converted["reasoning_details"] = reasoning_details
            if compat.replay_reasoning_mode == "keep":
                if reasoning and not has_reasoning_details:
                    if compat.replay_assistant_reasoning_content:
                        converted["reasoning_content"] = reasoning
                    else:
                        converted["reasoning"] = reasoning
                elif (
                    not has_reasoning_details
                    and compat.replay_assistant_reasoning_content
                    and message.get("tool_calls")
                ):
                    # 少数模型同一轮只出 tool_calls、流里未单独给推理段，仍须带空串以满足校验。
                    converted["reasoning_content"] = ""
            elif compat.replay_reasoning_mode == "textify" and reasoning:
                content = converted.get("content", "")
                thinking_text = f"<thinking>\n{reasoning}\n</thinking>"
                converted["content"] = (
                    f"{thinking_text}\n\n{content}" if content else thinking_text
                )
            elif compat.replay_reasoning_mode == "drop":
                converted.pop("reasoning", None)
                converted.pop("reasoning_details", None)

        converted.pop("_usage", None)
        converted.pop("_finish_reason", None)
        converted.pop("_reasoning", None)
        converted.pop("_reasoning_details", None)
        if not compat.replay_reasoning_details:
            converted.pop("reasoning_details", None)
        converted.pop("_blocks", None)
        converted.pop("_duration_ms", None)
        converted.pop("_skill_origin", None)
        converted.pop("_error", None)
        converted.pop(_IMAGE_PART_INDICES_FIELD, None)
        if converted.get("content") is None:
            converted["content"] = ""
        converted = _sanitize_tool_call_arguments_for_replay(converted)
        if converted.get("role") == "tool":
            converted.pop("name", None)
        if converted.get("role") == "tool" and isinstance(
            converted.get("content"), list
        ):
            if compat.supports_image_input and compat.tool_result_image_mode == "inline":
                pass  # 保留多模态 content list
            elif compat.supports_image_input and compat.tool_result_image_mode == "user_message":
                # 提取图片，tool message 只保留文本
                image_parts = []
                text_parts = []
                for part in converted["content"]:
                    if isinstance(part, dict) and part.get("type") in {"image_url", "image"}:
                        image_parts.append(part)
                    elif isinstance(part, dict) and part.get("type") == "text":
                        text_parts.append(part.get("text", ""))
                converted["content"] = "\n".join(text_parts) or ""
                result.append(converted)
                if image_parts:
                    pending_tool_images.extend(image_parts)
                continue
            else:
                # 不支持图片或 disabled：降级为纯文本
                text_parts = [
                    p.get("text", "") for p in converted["content"]
                    if isinstance(p, dict) and p.get("type") == "text"
                ]
                converted["content"] = "\n".join(text_parts) or ""
        result.append(converted)
    _flush_pending_tool_images()
    return result


def _profile_supports_image_input(profile: LLMProfile) -> bool:
    if not _profile_supports_image_input_fast(profile):
        return False
    if profile.model_capabilities_resolved:
        return True
    capabilities = fetch_model_capabilities(
        base_url=profile.api_base,
        api_key=profile.api_key,
    )
    if capabilities is None or capabilities.resolve_model_id(profile.model) is None:
        return False
    return capabilities.supports_image(
        profile.model,
        supports_vision=profile.supports_vision,
    )


def _profile_supports_image_input_fast(profile: LLMProfile) -> bool:
    if not profile.supports_vision:
        return False
    if is_model_marked_text_only(profile.api_base, profile.model):
        return False
    return True


async def _profile_supports_image_input_async(profile: LLMProfile) -> bool:
    return await asyncio.to_thread(_profile_supports_image_input, profile)


def _build_request_kwargs(
    profile: LLMProfile,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    compat: OpenAICompat,
) -> tuple[dict[str, Any], dict[str, Any]]:
    kwargs: dict[str, Any] = {
        "model": profile.model,
        "messages": messages,
        "stream": True,
    }
    if compat.supports_stream_usage:
        kwargs["stream_options"] = {"include_usage": True}
    if tools:
        kwargs["tools"] = tools

    extra_body, thinking_kwargs = compat.build_thinking_params(profile.enable_thinking)
    kwargs.update(thinking_kwargs)
    if profile.provider_order and "openrouter.ai" in profile.api_base.lower():
        extra_body["provider"] = {"order": profile.provider_order}
    request_options = {"extra_body": extra_body} if extra_body else {}
    return kwargs, request_options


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


def _session_affinity_headers(headers: dict[str, str]) -> dict[str, str]:
    """Add the session affinity headers understood by common LLM proxies.

    Keep this provider-agnostic: the same request may go through an OpenAI
    compatible gateway, OpenRouter, or another proxy, and callers should not
    need to maintain a base-URL-specific header policy.
    """
    session_id = next(
        (
            value.strip()
            for key, value in headers.items()
            if key.lower() == "x-session-id" and value.strip()
        ),
        "",
    )
    if not session_id:
        session_id = next(
            (
                value.strip()
                for key, value in headers.items()
                if key.lower() == "x-trace-session-id" and value.strip()
            ),
            "",
        )
    if not session_id:
        return headers

    affinity_header_names = {
        "session_id",
        "x-client-request-id",
        "x-session-affinity",
        "x-session-id",
    }
    result = {
        key: value
        for key, value in headers.items()
        if key.lower() not in affinity_header_names
    }
    result["session_id"] = session_id
    result["x-client-request-id"] = uuid.uuid4().hex
    result["x-session-affinity"] = session_id
    result["x-session-id"] = session_id
    return result


def _validate_current_user_auth(profile: LLMProfile) -> None:
    if profile.model_auth_mode != "current_user":
        return
    user_id = next(
        (
            value.strip()
            for key, value in profile.extra_headers.items()
            if key.lower() == USER_ID_HEADER.lower() and value.strip()
        ),
        "",
    )
    if not profile.api_key.strip() or not user_id:
        raise RuntimeError(
            "当前用户身份模型请求必须同时携带访问令牌和 X-User-ID"
        )


class OpenAICompatLLMClient(LLMClientProtocol):
    """Stateless implementation of the core LLM protocol."""

    def __init__(self, profile: LLMProfile) -> None:
        self._profile = profile

    @property
    def default_model(self) -> str:
        return self._profile.model

    def _resolve_profile(self, config: LLMRequestConfig | None) -> LLMProfile:
        profile = self._profile.with_request(config)
        if not profile.backend:
            profile = LLMProfile(
                model=profile.model,
                api_base=profile.api_base,
                api_key=profile.api_key,
                model_auth_mode=profile.model_auth_mode,
                extra_headers=dict(profile.extra_headers),
                drop_params=profile.drop_params,
                provider_order=list(profile.provider_order),
                enable_thinking=profile.enable_thinking,
                thinking_request_format=profile.thinking_request_format,
                backend="",
                context_window=profile.context_window,
                context_window_source=profile.context_window_source,
                supports_vision=profile.supports_vision,
                model_capabilities_resolved=profile.model_capabilities_resolved,
                tool_result_image_mode=profile.tool_result_image_mode,
                request_timeout_seconds=profile.request_timeout_seconds,
            )
        return profile

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        profile = self._resolve_profile(config)
        compat = resolve_compat(
            profile.model,
            profile.api_base,
            profile.backend,
            thinking_request_format=profile.thinking_request_format,
            supports_vision_override=_profile_supports_image_input_fast(profile),
            tool_result_image_mode=profile.tool_result_image_mode,
        )
        return _prepare_messages_for_request(messages, compat)

    _EMPTY_RESPONSE_MAX_RETRIES = 3

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,
        on_delta: Callable[[Any], None] | None = None,
        on_reasoning_delta: Callable[[str], None] | None = None,
        on_tool_call_created: Callable[[Any], None] | None = None,
    ) -> dict[str, Any]:
        profile = self._resolve_profile(config)
        _validate_current_user_auth(profile)
        compat = resolve_compat(
            profile.model,
            profile.api_base,
            profile.backend,
            thinking_request_format=profile.thinking_request_format,
            supports_vision_override=await _profile_supports_image_input_async(profile),
            tool_result_image_mode=profile.tool_result_image_mode,
        )
        prepared_messages = _prepare_messages_for_request(messages, compat)
        kwargs, request_options = _build_request_kwargs(
            profile,
            prepared_messages,
            tools,
            compat,
        )

        from .payload_log import capture_provider_response

        for attempt in range(1 + self._EMPTY_RESPONSE_MAX_RETRIES):
            try:
                result = await self._do_stream(
                    profile, compat, kwargs, request_options, prepared_messages,
                    on_delta=on_delta,
                    on_reasoning_delta=on_reasoning_delta,
                    on_tool_call_created=on_tool_call_created,
                )
            except asyncio.CancelledError:
                capture_provider_response(None, "cancelled")
                raise
            except Exception as exc:
                capture_provider_response(None, str(exc))
                raise
            if result is not None:
                capture_provider_response(result)
            else:
                capture_provider_response(None)
            if result is not None:
                return result
            if attempt < self._EMPTY_RESPONSE_MAX_RETRIES:
                delay = 2 ** attempt
                logger.warning(
                    "LLM returned empty response, retry %d/%d after %ds. model=%s",
                    attempt + 1, self._EMPTY_RESPONSE_MAX_RETRIES, delay, profile.model,
                )
                await asyncio.sleep(delay)

        for msg in prepared_messages[-2:]:
            logger.warning(
                "  recent message: role=%s content=%s",
                msg.get("role"),
                (str(msg.get("content", ""))[:200] or "(empty)"),
            )
        raise EmptyResponseError(
            f"模型 {profile.model} 返回了空响应（无文本内容也无工具调用），"
            f"已重试 {self._EMPTY_RESPONSE_MAX_RETRIES} 次仍为空。"
            "请检查当前对话是否触发了模型的安全过滤。"
        )

    async def _do_stream(
        self,
        profile: LLMProfile,
        compat: OpenAICompat,
        kwargs: dict[str, Any],
        request_options: dict[str, Any],
        prepared_messages: list[dict[str, Any]],
        *,
        on_delta: Callable[[Any], None] | None = None,
        on_reasoning_delta: Callable[[str], None] | None = None,
        on_tool_call_created: Callable[[Any], None] | None = None,
    ) -> dict[str, Any] | None:
        """Execute one streaming request. Returns None on empty response."""
        content_parts: list[str] = []
        reasoning_parts: list[str] = []
        reasoning_details: list[dict[str, Any]] = []
        tool_calls_acc: dict[int, dict[str, str]] = {}
        usage: CompletionUsage | None = None
        finish_reason: str | None = None

        request_hooks = [_capture_provider_http_request]
        if profile.model_auth_mode == "none":
            request_hooks.insert(0, _strip_provider_auth_header)
        async with httpx.AsyncClient(
            verify=get_ssl_verify(),
            timeout=httpx.Timeout(profile.request_timeout_seconds, connect=10),
            event_hooks={
                "request": request_hooks,
                "response": [_capture_provider_http_response],
            },
        ) as http_client:
            client = AsyncOpenAI(
                api_key=profile.api_key or "EMPTY",
                base_url=profile.api_base or None,
                default_headers=_session_affinity_headers(profile.extra_headers) or None,
                http_client=http_client,
            )
            try:
                async with _chat_completion_stream(client, kwargs, request_options) as stream:
                    async for chunk in stream:
                        # A buffered SSE stream may satisfy ``__anext__`` without
                        # suspending.  Explicitly re-queue this chat task so health,
                        # Socket.IO and other concurrent chats are not starved by a
                        # long run of immediately available chunks.
                        await asyncio.sleep(0)
                        chunk_usage = _stream_field(chunk, "usage")
                        if chunk_usage:
                            usage = chunk_usage

                        choices = _stream_field(chunk, "choices", [])
                        if not choices:
                            continue

                        choice = choices[0]
                        delta = _stream_field(choice, "delta", {})
                        choice_finish_reason = _stream_field(choice, "finish_reason")
                        if choice_finish_reason:
                            finish_reason = str(choice_finish_reason)

                        reasoning_text = _extract_reasoning(delta, compat)
                        chunk_reasoning_details = _extract_reasoning_details(delta, compat)
                        if chunk_reasoning_details:
                            reasoning_details.extend(chunk_reasoning_details)
                            if not reasoning_text:
                                reasoning_text = _reasoning_text_from_details(
                                    chunk_reasoning_details
                                ) or None
                        if reasoning_text:
                            reasoning_parts.append(reasoning_text)
                            if on_reasoning_delta:
                                on_reasoning_delta(reasoning_text)

                        content = _stream_field(delta, "content")
                        if content:
                            content_parts.append(str(content))
                            if on_delta:
                                on_delta(delta)

                        tool_calls = _stream_field(delta, "tool_calls", [])
                        if not tool_calls:
                            continue
                        for tool_call_delta in tool_calls:
                            index = _stream_field(tool_call_delta, "index")
                            if index not in tool_calls_acc:
                                tool_calls_acc[index] = {
                                    "id": "",
                                    "name": "",
                                    "arguments": "",
                                }
                            acc = tool_calls_acc[index]
                            tool_call_id = _stream_field(tool_call_delta, "id")
                            if tool_call_id:
                                acc["id"] = str(tool_call_id)
                            function = _stream_field(tool_call_delta, "function")
                            if function:
                                function_name = _stream_field(function, "name")
                                if function_name:
                                    acc["name"] = str(function_name)
                                    if on_tool_call_created:
                                        on_tool_call_created(
                                            ChoiceDeltaToolCall(
                                                index=index,
                                                id=acc["id"],
                                                type="function",
                                                function=ChoiceDeltaToolCallFunction(
                                                    name=acc["name"],
                                                    arguments="",
                                                ),
                                            )
                                        )
                                function_arguments = _stream_field(function, "arguments")
                                if function_arguments:
                                    arguments_delta = str(function_arguments)
                                    acc["arguments"] += arguments_delta
                                    if on_tool_call_created:
                                        on_tool_call_created(
                                            {
                                                "index": index,
                                                "id": acc["id"],
                                                "type": "function",
                                                "function": {
                                                    "name": acc["name"],
                                                },
                                                "arguments_delta": arguments_delta,
                                            }
                                        )
            except Exception as exc:
                _raise_if_image_input_unsupported(exc, profile)
                _raise_if_context_length_exceeded(exc)
                raise

        if finish_reason is None:
            logger.warning(
                "LLM stream ended without finish_reason. model=%s content_len=%d tool_calls=%d",
                profile.model,
                sum(len(part) for part in content_parts),
                len(tool_calls_acc),
            )
            raise RuntimeError(
                f"模型 {profile.model} 流式响应未正常结束（未收到 finish_reason），"
                "可能是服务端断流或网关超时，请重试。"
            )

        full_content = "".join(content_parts)
        if not full_content and not tool_calls_acc:
            empty_response: dict[str, Any] = {"_finish_reason": finish_reason}
            if usage:
                empty_response["_usage"] = (
                    usage if isinstance(usage, dict) else usage.model_dump(exclude_none=True)
                )
            from .payload_log import capture_provider_response

            capture_provider_response(empty_response)
            return None

        message = ChatCompletionMessage(role="assistant", content=full_content or None)
        result: dict[str, Any] = message.model_dump(exclude_none=True)
        if tool_calls_acc:
            result["tool_calls"] = [
                {
                    "id": tool_calls_acc[index]["id"],
                    "type": "function",
                    "function": {
                        "name": tool_calls_acc[index]["name"],
                        "arguments": tool_calls_acc[index]["arguments"],
                    },
                }
                for index in sorted(tool_calls_acc)
            ]

        full_reasoning = "".join(reasoning_parts)
        if full_reasoning:
            result["_reasoning"] = full_reasoning
        if reasoning_details:
            result["_reasoning_details"] = reasoning_details
        if full_reasoning or full_content or tool_calls_acc:
            blocks: list[dict[str, Any]] = []
            if full_reasoning:
                block: dict[str, Any] = {
                    "type": "thinking",
                    "thinking": full_reasoning,
                }
                blocks.append(block)
            if full_content:
                blocks.append({"type": "text", "text": full_content})
            for index in sorted(tool_calls_acc):
                tool_call = tool_calls_acc[index]
                blocks.append(
                    {
                        "type": "tool_call",
                        "id": tool_call["id"],
                        "name": tool_call["name"],
                        "arguments": tool_call["arguments"],
                    }
                )
            result["_blocks"] = blocks
        if usage:
            result["_usage"] = (
                usage if isinstance(usage, dict) else usage.model_dump(exclude_none=True)
            )
        if finish_reason:
            result["_finish_reason"] = finish_reason
        return result


class RuntimeLLMClient(LLMClientProtocol):
    """Resolve one immutable profile snapshot for every outbound LLM call."""

    def __init__(
        self,
        profile_getter: Callable[[], LLMProfile],
        profile_resolver: Callable[[str | None], LLMProfile] | None = None,
    ) -> None:
        self._profile_getter = profile_getter
        self._profile_resolver = profile_resolver

    def _profile_for(self, config: LLMRequestConfig | None) -> LLMProfile:
        if self._profile_resolver is not None:
            return self._profile_resolver(config.model if config is not None else None)
        return self._profile_getter()

    def _resolve_request(
        self,
        config: LLMRequestConfig | None,
    ) -> tuple[LLMProfile, LLMRequestConfig | None]:
        profile = self._profile_for(config)
        if (
            self._profile_resolver is not None
            and config is not None
            and config.model
            and config.model != profile.model
        ):
            config = replace(config, model=profile.model)
        return profile, config

    @property
    def default_model(self) -> str:
        return self._profile_getter().model

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        profile, config = self._resolve_request(config)
        client = OpenAICompatLLMClient(profile)
        return client.prepare_history(messages, config=config)

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,
        on_delta: Callable[[Any], None] | None = None,
        on_reasoning_delta: Callable[[str], None] | None = None,
        on_tool_call_created: Callable[[Any], None] | None = None,
    ) -> dict[str, Any]:
        profile, config = self._resolve_request(config)
        client = OpenAICompatLLMClient(profile)
        return await client.complete(
            messages,
            tools=tools,
            config=config,
            on_delta=on_delta,
            on_reasoning_delta=on_reasoning_delta,
            on_tool_call_created=on_tool_call_created,
        )
