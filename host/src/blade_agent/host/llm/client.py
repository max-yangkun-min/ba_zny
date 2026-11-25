"""Stateless OpenAI-compatible LLM client."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import replace
from typing import Any
from dataclasses import dataclass

import httpx
from openai import APIError, AsyncOpenAI, AsyncStream
from openai.types import CompletionUsage
from openai.types.chat import ChatCompletionMessage
from openai.types.chat.chat_completion_chunk import (
    ChoiceDeltaToolCall,
    ChoiceDeltaToolCallFunction,
)

from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.runtime.types import LLMRequestConfig

from .compat import (
    DialectResolution,
    OpenAICompat,
    REASONING_LEVELS,
    normalize_reasoning_level,
    resolve_dialect,
)
from .config import LLMProfile, USER_ID_HEADER, get_ssl_verify
from .errors import (
    ContextLengthExceeded,
    EmptyResponseError,
    ImageInputUnsupported,
    IncompleteStreamError,
    LLMError,
    ProviderLLMError,
    _extract_error_details,
    _raise_if_context_length_exceeded,
    _raise_if_image_input_unsupported,
    probe_hint_for_error,
    normalize_provider_error,
    safe_error_summary,
)
from .messages import merge_reasoning_detail_fragments, prepare_messages_for_request
from .personal_transport import async_transport, endpoint
from .repair import Repair
from .model_capabilities import (
    fetch_model_capabilities,
    is_known_text_only_model,
    is_model_marked_text_only,
)

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ReasoningDecision:
    level: str | None
    wire_value: str | None = None


def _reasoning_decision(
    profile: LLMProfile, compat: OpenAICompat | None = None
) -> ReasoningDecision:
    level = normalize_reasoning_level(profile.reasoning_level)
    if level == "off":
        if compat is not None and not compat.off_supported:
            raise LLMError(
                f"模型 {profile.model} 不支持关闭思考，请重新选择可用档位。"
            )
        return ReasoningDecision("off")
    if level == "minimal" and not profile.reasoning_effort_map:
        if compat is None or compat.effort_for(level) is None:
            return ReasoningDecision(None)
    if level is None or not profile.reasoning_effort_map:
        return ReasoningDecision(level)
    if (
        level not in profile.reasoning_effort_map
        or profile.reasoning_effort_map[level] is None
    ):
        raise LLMError(
            f"模型 {profile.model} 当前不支持思考档位 {level}，请重新选择可用档位。"
        )
    return ReasoningDecision(level, profile.reasoning_effort_map[level])


__all__ = [
    "ContextLengthExceeded",
    "EmptyResponseError",
    "ImageInputUnsupported",
    "IncompleteStreamError",
    "LLMError",
    "ProviderLLMError",
    "OpenAICompatLLMClient",
    "RuntimeLLMClient",
]


def _internal_decision_trace(
    messages: list[dict[str, Any]],
) -> dict[str, Any]:
    """Keep prompt assembly diagnostics out of the provider request body."""
    for message in messages:
        trace = message.get("_decision_trace")
        if isinstance(trace, dict):
            return dict(trace)
    return {}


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


async def _chat_completion_non_stream(
    client: AsyncOpenAI,
    kwargs: dict[str, Any],
    request_options: dict[str, Any],
) -> dict[str, Any]:
    """Retry an empty provider stream as one regular JSON completion."""
    body = dict(kwargs)
    body["stream"] = False
    body.pop("stream_options", None)
    extra_body = request_options.get("extra_body")
    if isinstance(extra_body, dict):
        body.update(extra_body)
    direct_post = getattr(client, "post", None)
    if callable(direct_post):
        return await direct_post(
            "/chat/completions",
            # OpenAI SDK 会从 cast_to 解包 Dict 的键值类型；裸 dict 没有
            # 类型参数，会在 construct_type() 中触发 expected 2, got 0。
            cast_to=dict[str, Any],
            body=body,
        )
    return await client.chat.completions.create(
        **body,
    )


def _stream_field(value: Any, field: str, default: Any = None) -> Any:
    if isinstance(value, dict):
        return value.get(field, default)
    return getattr(value, field, default)


def _is_provider_empty_stream_error(exc: BaseException) -> bool:
    return (
        isinstance(exc, APIError)
        and "provider returned an empty response" in str(exc).lower()
    )


def _result_from_non_stream_completion(
    completion: dict[str, Any],
    compat: OpenAICompat,
    *,
    on_delta: Callable[[Any], None] | None = None,
    on_reasoning_delta: Callable[[str], None] | None = None,
    on_tool_call_created: Callable[[Any], None] | None = None,
) -> dict[str, Any] | None:
    choices = _stream_field(completion, "choices", [])
    if not choices:
        return None
    choice = choices[0]
    message = _stream_field(choice, "message", {})
    content = _stream_field(message, "content")
    content_text = str(content) if content else ""
    reasoning = _extract_reasoning(message, compat) or ""
    reasoning_details = _extract_reasoning_details(message, compat)
    if reasoning_details and not reasoning:
        reasoning = _reasoning_text_from_details(reasoning_details) or ""
    tool_calls = _stream_field(message, "tool_calls", []) or []
    if not content_text and not tool_calls:
        return None

    if content_text and on_delta:
        on_delta({"content": content_text})
    if reasoning and on_reasoning_delta:
        on_reasoning_delta(reasoning)
    if on_tool_call_created:
        for index, tool_call in enumerate(tool_calls):
            function = _stream_field(tool_call, "function", {})
            on_tool_call_created(
                ChoiceDeltaToolCall(
                    index=index,
                    id=str(_stream_field(tool_call, "id", "")),
                    type="function",
                    function=ChoiceDeltaToolCallFunction(
                        name=str(_stream_field(function, "name", "")),
                        arguments=str(_stream_field(function, "arguments", "")),
                    ),
                )
            )

    result: dict[str, Any] = {"role": "assistant"}
    if content_text:
        result["content"] = content_text
    if tool_calls:
        result["tool_calls"] = tool_calls
    if reasoning:
        result["_reasoning"] = reasoning
    if reasoning_details:
        result["_reasoning_details"] = reasoning_details

    blocks: list[dict[str, Any]] = []
    if reasoning:
        blocks.append({"type": "thinking", "thinking": reasoning})
    if content_text:
        blocks.append({"type": "text", "text": content_text})
    for tool_call in tool_calls:
        function = _stream_field(tool_call, "function", {})
        blocks.append(
            {
                "type": "tool_call",
                "id": str(_stream_field(tool_call, "id", "")),
                "name": str(_stream_field(function, "name", "")),
                "arguments": str(_stream_field(function, "arguments", "")),
            }
        )
    if blocks:
        result["_blocks"] = blocks
    usage = _stream_field(completion, "usage")
    if usage:
        result["_usage"] = (
            usage if isinstance(usage, dict) else usage.model_dump(exclude_none=True)
        )
    finish_reason = _stream_field(choice, "finish_reason")
    if finish_reason:
        result["_finish_reason"] = str(finish_reason)
    return result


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
    # The name heuristic only stands in for a capability nobody has resolved yet.
    # Once the profile carries a resolved answer (provider catalog, admin config
    # or the user's own model settings), that answer wins; otherwise a vision
    # model that happens to share a known text-only name is silently downgraded
    # even though the rest of the platform (model picker, attachments) still
    # treats it as image-capable. A wrong claim is corrected at runtime by the
    # rejection mark below once the provider refuses an image.
    if not profile.model_capabilities_resolved and is_known_text_only_model(profile.model):
        return False
    if is_model_marked_text_only(profile.api_base, profile.model):
        return False
    return True


async def _profile_supports_image_input_async(profile: LLMProfile) -> bool:
    return await asyncio.to_thread(_profile_supports_image_input, profile)


def _log_probe_hint(
    exc: Exception,
    profile: LLMProfile,
    compat: OpenAICompat,
) -> None:
    """A 400 usually means one dialect switch is wrong — say which one."""
    status_code, _error, message = _extract_error_details(exc)
    if status_code != 400:
        return
    hint = probe_hint_for_error(message)
    if not hint:
        return
    logger.warning(
        "model %s rejected the request (dialect=%s): %s %s",
        profile.model,
        compat.family,
        safe_error_summary(message),
        hint,
    )
    from .payload_log import capture_decision_trace

    capture_decision_trace({"probe_hint": hint})


def _resolve_dialect_for(
    profile: LLMProfile,
    *,
    supports_vision: bool,
) -> DialectResolution:
    """Resolve the dialect for one profile snapshot, keeping the decision trace."""
    resolution = resolve_dialect(
        profile.model,
        profile.api_base,
        profile.backend,
        dialect=profile.dialect,
        thinking_request_format=profile.thinking_request_format,
        supports_vision_override=supports_vision,
        tool_result_image_mode=profile.tool_result_image_mode,
        thinking_off_mode=profile.thinking_off_mode or None,
    )
    compat = resolution.compat
    overrides = list(resolution.overrides)
    has_manual_reasoning_levels = bool(
        profile.reasoning_effort_map
        and any(value is not None for value in profile.reasoning_effort_map.values())
    )
    if profile.supports_developer_role is not None:
        compat = replace(
            compat,
            supports_developer_role=profile.supports_developer_role,
        )
        overrides.append(f"supports_developer_role={profile.supports_developer_role}")
    if profile.supports_reasoning_effort is False and not has_manual_reasoning_levels:
        if compat.thinking_request_format in {
            "openai_reasoning_effort",
            "openrouter_reasoning",
        }:
            compat = replace(compat, thinking_levels=(), thinking_request_format="none")
        else:
            compat = replace(compat, thinking_levels=())
        overrides.append("supports_reasoning_effort=False")
    elif has_manual_reasoning_levels and compat.thinking_request_format == "none":
        compat = replace(
            compat,
            thinking_request_format="openai_reasoning_effort",
        )
        overrides.append("manual_reasoning_effort_map=openai_reasoning_effort")
    if profile.supports_stream_usage is not None:
        compat = replace(compat, supports_stream_usage=profile.supports_stream_usage)
        overrides.append(f"supports_stream_usage={profile.supports_stream_usage}")
    return replace(resolution, compat=compat, overrides=tuple(overrides))


def _build_request_kwargs(
    profile: LLMProfile,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    compat: OpenAICompat,
    reasoning: ReasoningDecision | None = None,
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
        # 默认不发送 tool_choice：它对多数服务是默认行为，而 DeepSeek 思考模式等
        # 会直接拒绝。只有管理员显式开启、且方言确实接受时才发送。
        tool_choice = profile.tool_choice or "omit"
        if tool_choice == "omit" and profile.send_tool_choice:
            tool_choice = "auto"
        if tool_choice != "omit" and compat.supports_tool_choice:
            kwargs["tool_choice"] = tool_choice

    if profile.max_tokens and profile.max_tokens > 0:
        field_name = (
            compat.max_tokens_field
            if profile.max_tokens_field in ("", "auto")
            else profile.max_tokens_field
        )
        kwargs[field_name] = profile.max_tokens
    if profile.temperature is not None:
        kwargs["temperature"] = profile.temperature
    if profile.top_p is not None:
        kwargs["top_p"] = profile.top_p

    decision = reasoning or _reasoning_decision(profile, compat)
    if decision.level is not None and decision.wire_value is not None:
        extra_body, thinking_kwargs = compat.build_thinking_params(
            profile.enable_thinking,
            decision.level,
            decision.wire_value,
        )
    else:
        extra_body, thinking_kwargs = compat.build_thinking_params(
            profile.enable_thinking,
            decision.level,
        )
    kwargs.update(thinking_kwargs)
    if profile.provider_order and "openrouter.ai" in profile.api_base.lower():
        extra_body["provider"] = {"order": profile.provider_order}
    if profile.extra_body:
        extra_body.update(profile.extra_body)
    request_options = {"extra_body": extra_body} if extra_body else {}
    return kwargs, request_options


_UNSUPPORTED_REASONING_LEVEL_RE = re.compile(
    r"valid levels?\s*:\s*(\[[^\]]*\]|[^\n]+)", re.IGNORECASE
)


def _reasoning_fallback(
    profile: LLMProfile, exc: Exception
) -> ReasoningDecision | None:
    status, _, message = _extract_error_details(exc)
    if not profile.enable_thinking or status not in {None, 400, 422}:
        return None
    match = _UNSUPPORTED_REASONING_LEVEL_RE.search(message)
    requested = normalize_reasoning_level(profile.reasoning_level) or (
        "medium" if profile.enable_thinking else None
    )
    if not match or requested in (None, "off"):
        return None
    raw_list = match.group(1).split(";", 1)[0].strip(" []")
    raw_list = re.split(r"(?<=[.!?])\s+(?=[A-Za-z])", raw_list, maxsplit=1)[0]
    advertised: list[str] = []
    entries = [
        part
        for entry in raw_list.split(",")
        for part in re.split(r"\s+(?:and|or)\s+", entry, flags=re.IGNORECASE)
    ]
    for entry in entries:
        value = entry.strip().strip("'\"").strip(".!?")
        value = re.sub(r"^(?:and|or)\s+", "", value, flags=re.IGNORECASE)
        if value.lower() in {"", "and", "or"}:
            continue
        if (
            normalize_reasoning_level(value) is None
            and value not in profile.reasoning_effort_map.values()
        ):
            continue
        advertised.append(value)
    reverse_map = {
        value: normalized_level
        for level, value in profile.reasoning_effort_map.items()
        if value and (normalized_level := normalize_reasoning_level(level)) is not None
    }
    levels = [
        reverse_map.get(item) or normalize_reasoning_level(item) for item in advertised
    ]
    allowed = [
        (level, value)
        for level, value in zip(levels, advertised)
        if level and level != "off"
    ]
    if not allowed:
        return None
    rejected_wire = _reasoning_decision(profile).wire_value
    candidates = [(level, value) for level, value in allowed if value != rejected_wire]
    if not candidates:
        return None
    target = REASONING_LEVELS.index(requested)
    level, value = min(
        candidates,
        key=lambda item: (
            abs(REASONING_LEVELS.index(item[0]) - target),
            -REASONING_LEVELS.index(item[0]),
        ),
    )
    return ReasoningDecision(level, value)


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
        raise RuntimeError("当前用户身份模型请求必须同时携带访问令牌和 X-User-ID")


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
            profile = replace(profile, backend="")
        return profile

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        profile = self._resolve_profile(config)
        resolution = _resolve_dialect_for(
            profile,
            supports_vision=_profile_supports_image_input_fast(profile),
        )
        return prepare_messages_for_request(messages, resolution.compat)

    _RESPONSE_MAX_RETRIES = 3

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
        resolution = _resolve_dialect_for(
            profile,
            supports_vision=await _profile_supports_image_input_async(profile),
        )
        compat = resolution.compat
        repairs: list[Repair] = []
        request_decision_trace = _internal_decision_trace(messages)
        prepared_messages = prepare_messages_for_request(
            messages, compat, repairs, for_send=True
        )
        from ..sessions.image_assets import current_image_store
        from .images import compress_message_images, has_message_images
        image_store = current_image_store.get()
        if compat.supports_image_input and has_message_images(prepared_messages):
            if image_store is not None:
                prepared_messages = await asyncio.to_thread(image_store.materialize, prepared_messages)
            else:
                prepared_messages = await asyncio.to_thread(compress_message_images, prepared_messages)
        reasoning = _reasoning_decision(profile, compat)
        kwargs, request_options = _build_request_kwargs(
            profile,
            prepared_messages,
            tools,
            compat,
            reasoning,
        )

        from .payload_log import capture_decision_trace, capture_provider_response

        capture_decision_trace(
            {
                **request_decision_trace,
                **resolution.as_trace(),
                "reasoning_level": profile.reasoning_level or "",
                "enable_thinking": profile.enable_thinking,
                "repairs": [item.as_dict() for item in repairs],
            }
        )

        reasoning_fallback_used = False
        for attempt in range(1 + self._RESPONSE_MAX_RETRIES):
            try:
                result = await self._do_stream(
                    profile,
                    compat,
                    kwargs,
                    request_options,
                    prepared_messages,
                    on_delta=on_delta,
                    on_reasoning_delta=on_reasoning_delta,
                    on_tool_call_created=on_tool_call_created,
                )
            except asyncio.CancelledError:
                capture_provider_response(None, "cancelled")
                raise
            except IncompleteStreamError as exc:
                capture_provider_response(None, str(exc))
                if attempt < self._RESPONSE_MAX_RETRIES:
                    delay = 2**attempt
                    logger.warning(
                        "LLM stream ended without finish_reason, retry %d/%d after %ds. "
                        "model=%s",
                        attempt + 1,
                        self._RESPONSE_MAX_RETRIES,
                        delay,
                        profile.model,
                    )
                    if on_delta:
                        on_delta({"_stream_reset": True})
                    await asyncio.sleep(delay)
                    continue
                raise
            except Exception as exc:
                normalized = normalize_provider_error(
                    exc, model=profile.model, auth_mode=profile.model_auth_mode
                )
                capture_provider_response(None, str(normalized) if normalized else safe_error_summary(str(exc)))
                if (
                    not reasoning_fallback_used
                    and attempt < self._RESPONSE_MAX_RETRIES
                    and normalized is not None
                    and normalized.category == "unknown"
                ):
                    fallback = _reasoning_fallback(profile, exc)
                    if fallback is not None:
                        kwargs, request_options = _build_request_kwargs(
                            profile, prepared_messages, tools, compat, fallback
                        )
                        reasoning_fallback_used = True
                        if on_delta:
                            on_delta({"_stream_reset": True})
                        continue
                if normalized is not None:
                    if normalized.retryable and attempt < self._RESPONSE_MAX_RETRIES:
                        delay = 2**attempt
                        logger.warning(
                            "Transient LLM provider error (%s), retry %d/%d after %ds. model=%s",
                            normalized.category,
                            attempt + 1,
                            self._RESPONSE_MAX_RETRIES,
                            delay,
                            profile.model,
                        )
                        if on_delta:
                            on_delta({"_stream_reset": True})
                        await asyncio.sleep(delay)
                        continue
                    raise normalized from exc
                raise
            if result is not None:
                capture_provider_response(result)
            else:
                capture_provider_response(None)
            if result is not None:
                return result
            if attempt < self._RESPONSE_MAX_RETRIES:
                delay = 2**attempt
                logger.warning(
                    "LLM returned empty response, retry %d/%d after %ds. model=%s",
                    attempt + 1,
                    self._RESPONSE_MAX_RETRIES,
                    delay,
                    profile.model,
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
            f"已重试 {self._RESPONSE_MAX_RETRIES} 次仍为空。"
            "请稍后重试，或检查该模型的服务路由与流式回复兼容性。"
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
        tool_calls_acc: dict[int, dict[str, Any]] = {}
        first_output_at: float | None = None
        stream_duration_ms: int | None = None
        usage: CompletionUsage | None = None
        finish_reason: str | None = None

        request_hooks = [_capture_provider_http_request]
        personal = profile.model_auth_mode == "personal_key"
        explicit_auth = (
            next(
                (value for key, value in profile.extra_headers.items() if key.lower() == "authorization"),
                None,
            )
            if personal
            else None
        )
        if profile.model_auth_mode == "none" or (personal and not profile.api_key):
            if explicit_auth is not None:
                async def _apply_explicit_auth(request: httpx.Request) -> None:
                    request.headers["Authorization"] = explicit_auth

                request_hooks.insert(0, _apply_explicit_auth)
            else:
                request_hooks.insert(0, _strip_provider_auth_header)
        if personal:
            target = endpoint(profile.api_base, "/chat/completions")

            async def set_personal_endpoint(request: httpx.Request) -> None:
                request.url = target

            request_hooks.insert(0, set_personal_endpoint)
        verify = get_ssl_verify() and profile.verify_ssl
        transport = async_transport(profile.api_base, profile.proxy_url, verify) if personal else None
        async with httpx.AsyncClient(
            trust_env=not personal and profile.model_auth_mode != "internal_proxy",
            verify=verify,
            transport=transport,
            timeout=httpx.Timeout(profile.request_timeout_seconds, connect=10),
            event_hooks={
                "request": request_hooks,
                "response": [_capture_provider_http_response],
            },
        ) as http_client:
            client = AsyncOpenAI(
                api_key=profile.api_key or "EMPTY",
                base_url=profile.api_base or None,
                default_headers=_session_affinity_headers(profile.extra_headers)
                or None,
                http_client=http_client,
                # Apply category-aware retries in complete(), including no retry for quota errors.
                max_retries=0,
            )
            try:
                async with _chat_completion_stream(
                    client, kwargs, request_options
                ) as stream:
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
                        chunk_reasoning_details = _extract_reasoning_details(
                            delta, compat
                        )
                        if chunk_reasoning_details:
                            reasoning_details = merge_reasoning_detail_fragments(
                                reasoning_details, chunk_reasoning_details
                            )
                            if not reasoning_text:
                                reasoning_text = (
                                    _reasoning_text_from_details(
                                        chunk_reasoning_details
                                    )
                                    or None
                                )
                        content = _stream_field(delta, "content")
                        tool_calls = _stream_field(delta, "tool_calls", [])
                        if first_output_at is None and (reasoning_text or content or tool_calls):
                            first_output_at = time.monotonic()
                        if reasoning_text:
                            reasoning_parts.append(reasoning_text)
                            if on_reasoning_delta:
                                on_reasoning_delta(reasoning_text)

                        if content:
                            content_parts.append(str(content))
                            if on_delta:
                                on_delta(delta)

                        if not tool_calls:
                            continue
                        for tool_call_delta in tool_calls:
                            index = _stream_field(tool_call_delta, "index")
                            if index not in tool_calls_acc:
                                tool_calls_acc[index] = {
                                    "id": "",
                                    "name": "",
                                    "arguments": "",
                                    "created": False,
                                    "pending_argument_deltas": [],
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
                                function_arguments = _stream_field(
                                    function, "arguments"
                                )
                                if function_arguments:
                                    arguments_delta = str(function_arguments)
                                    acc["arguments"] += arguments_delta
                                    acc["pending_argument_deltas"].append(
                                        arguments_delta
                                    )
                            if not acc["created"] and acc["id"] and acc["name"]:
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
                                acc["created"] = True
                            if acc["created"]:
                                if on_tool_call_created:
                                    for arguments_delta in acc[
                                        "pending_argument_deltas"
                                    ]:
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
                                acc["pending_argument_deltas"].clear()
                    if first_output_at is not None:
                        stream_duration_ms = round((time.monotonic() - first_output_at) * 1000)
            except APIError as exc:
                if not _is_provider_empty_stream_error(exc):
                    _raise_if_image_input_unsupported(exc, profile)
                    _raise_if_context_length_exceeded(exc)
                    _log_probe_hint(exc, profile, compat)
                    raise
                logger.warning(
                    "Provider returned an empty stream; retrying once without streaming. model=%s",
                    profile.model,
                )
                try:
                    completion = await _chat_completion_non_stream(
                        client, kwargs, request_options
                    )
                except Exception as fallback_exc:
                    _raise_if_image_input_unsupported(fallback_exc, profile)
                    _raise_if_context_length_exceeded(fallback_exc)
                    _log_probe_hint(fallback_exc, profile, compat)
                    if _is_provider_empty_stream_error(fallback_exc):
                        return None
                    raise
                return _result_from_non_stream_completion(
                    completion,
                    compat,
                    on_delta=on_delta,
                    on_reasoning_delta=on_reasoning_delta,
                    on_tool_call_created=on_tool_call_created,
                )
            except Exception as exc:
                _raise_if_image_input_unsupported(exc, profile)
                _raise_if_context_length_exceeded(exc)
                _log_probe_hint(exc, profile, compat)
                raise

        if finish_reason is None:
            logger.warning(
                "LLM stream ended without finish_reason. model=%s content_len=%d tool_calls=%d",
                profile.model,
                sum(len(part) for part in content_parts),
                len(tool_calls_acc),
            )
            raise IncompleteStreamError(
                f"模型 {profile.model} 流式响应未正常结束（未收到 finish_reason），"
                "可能是服务端断流或网关超时，请重试。"
            )

        full_content = "".join(content_parts)
        if not full_content and not tool_calls_acc:
            empty_response: dict[str, Any] = {"_finish_reason": finish_reason}
            if usage:
                empty_response["_usage"] = (
                    usage
                    if isinstance(usage, dict)
                    else usage.model_dump(exclude_none=True)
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
                usage
                if isinstance(usage, dict)
                else usage.model_dump(exclude_none=True)
            )
        if finish_reason:
            result["_finish_reason"] = finish_reason
        if stream_duration_ms is not None:
            result["_stream_duration_ms"] = stream_duration_ms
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
        profile = self._profile_getter()
        return profile.config_id or profile.model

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
