from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any, get_args

import pytest
import httpx
from openai import APIError

from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host.llm import EngineConfig, LLMProfile, OpenAICompatLLMClient
from blade_agent.host.llm import client as llm_client
from blade_agent.host.llm import model_capabilities
from blade_agent.host.llm.client import (
    ImageInputUnsupported,
    _build_request_kwargs,
    _capture_provider_http_request,
    _capture_provider_http_response,
    _chat_completion_stream,
    _profile_supports_image_input,
    ReasoningDecision,
    _reasoning_fallback,
    _reasoning_decision,
)
from blade_agent.host.llm.errors import normalize_provider_error
from blade_agent.host.llm.messages import (
    prepare_messages_for_request as _prepare_messages_for_request,
)
from blade_agent.host.llm.repair import repair_messages
from blade_agent.host.llm.compat import (
    OpenAICompat,
    ThinkingRequestFormat,
    resolve_compat,
)

TOOL_IMAGE_OBSERVATION_REMINDER = (
    "<system-reminder>\n"
    "<tool-observation>\n"
    "以下图片来自上一条工具调用结果，不是用户的新请求。\n"
    "请把它当作当前任务的观察材料，继续完成当前任务，不要重新开始。\n"
    "</tool-observation>\n"
    "</system-reminder>"
)


def test_reasoning_fallback_ignores_metadata_after_advertised_levels() -> None:
    profile = LLMProfile(
        model="model-delimited-levels",
        api_base="https://openrouter.ai/api/v1",
        dialect="openrouter",
        enable_thinking=True,
        reasoning_level="max",
        reasoning_effort_map={},
    )
    fallback = _reasoning_fallback(
        profile,
        Exception('Valid levels: "low", "medium", "high"; received: "max"'),
    )
    assert fallback == ReasoningDecision("high", "high")


def test_reasoning_fallback_accepts_list_conjunctions() -> None:
    profile = LLMProfile(
        model="model-conjunction-levels",
        api_base="https://example.test",
        reasoning_level="max",
    )
    assert _reasoning_fallback(
        profile, Exception("Valid levels: low, medium, or high")
    ) == ReasoningDecision("high", "high")


def test_reasoning_fallback_stops_at_sentence_metadata() -> None:
    profile = LLMProfile(
        model="model-sentence-levels",
        api_base="https://example.test",
        reasoning_level="max",
    )
    assert _reasoning_fallback(
        profile,
        Exception("Valid levels: low, medium, high. Received: max"),
    ) == ReasoningDecision("high", "high")


def test_reasoning_fallback_handles_case_insensitive_metadata_and_keys() -> None:
    profile = LLMProfile(
        model="model-case-levels",
        api_base="https://example.test",
        reasoning_level="MAX",
        reasoning_effort_map={"HIGH": "advanced", "max": "maximum"},
    )
    assert _reasoning_fallback(
        profile,
        Exception("Valid levels: advanced. received: maximum"),
    ) == ReasoningDecision("high", "advanced")


def test_reasoning_fallback_uses_implicit_medium_request() -> None:
    profile = LLMProfile(
        model="model-implicit-level",
        api_base="https://example.test",
        enable_thinking=True,
    )
    assert _reasoning_fallback(
        profile, Exception("Valid levels: low, high. received: medium")
    ) == ReasoningDecision("high", "high")


def test_reasoning_decision_keeps_minimal_for_dialects_with_native_mapping() -> None:
    profile = LLMProfile(
        model="deepseek-chat",
        api_base="https://api.deepseek.com",
        reasoning_level="minimal",
    )
    compat = resolve_compat(profile.model, profile.api_base, profile.backend)
    assert _reasoning_decision(profile, compat) == ReasoningDecision("minimal")


def test_reasoning_fallback_does_not_retry_rejected_custom_wire_value() -> None:
    profile = LLMProfile(
        model="model-custom-wire",
        api_base="https://example.test",
        reasoning_level="max",
        reasoning_effort_map={"high": "advanced", "max": "maximum"},
    )
    assert _reasoning_fallback(
        profile, Exception("Valid levels: advanced, maximum. received: maximum")
    ) == ReasoningDecision("high", "advanced")


def test_reasoning_fallback_excludes_all_rejected_wire_aliases() -> None:
    profile = LLMProfile(
        model="model-wire-aliases",
        api_base="https://example.test",
        reasoning_level="xhigh",
        reasoning_effort_map={"high": "high", "xhigh": "max", "max": "max"},
    )
    assert _reasoning_fallback(
        profile, Exception("Valid levels: high, max. received: max")
    ) == ReasoningDecision("high", "high")


@pytest.mark.parametrize(
    ("status", "body", "category", "retryable"),
    [
        (401, {"error": {"message": "token expired"}}, "authentication", False),
        (402, {"error": {"message": "Insufficient Balance"}}, "billing", False),
        (
            404,
            {"error": {"code": "model_not_found", "message": "missing"}},
            "model_not_found",
            False,
        ),
        (429, {"error": {"message": "model_cooldown"}}, "rate_limit", True),
        (503, {"error": {"message": "auth_unavailable"}}, "upstream_unavailable", True),
    ],
)
def test_provider_errors_are_normalized(status, body, category, retryable) -> None:
    exc = SimpleNamespace(status_code=status, body=body)
    normalized = normalize_provider_error(exc, model="grok-4.6")
    assert normalized is not None
    assert normalized.category == category
    assert normalized.retryable is retryable
    assert "grok-4.6" in normalized.user_message


def test_fixed_key_auth_error_guides_admin() -> None:
    normalized = normalize_provider_error(
        SimpleNamespace(status_code=401, body={"error": {"message": "unauthorized"}}),
        model="gateway/model",
        auth_mode="fixed_key",
    )
    assert normalized is not None
    assert "管理员" in normalized.user_message
    assert "重新生成访问令牌" not in normalized.user_message


@pytest.mark.asyncio
async def test_provider_http_hooks_capture_sdk_transport_attempts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests: list[tuple[dict[str, Any], str]] = []
    responses: list[tuple[dict[str, Any] | None, str | None]] = []
    monkeypatch.setattr(
        "blade_agent.host.llm.payload_log.capture_final_request",
        lambda body, url: requests.append((body, url)),
    )
    monkeypatch.setattr(
        "blade_agent.host.llm.payload_log.capture_provider_response",
        lambda response, error=None: responses.append((response, error)),
    )
    request = httpx.Request(
        "POST",
        "https://gateway-user:gateway-password@example.test/v1/chat/completions?key=secret#fragment",
        json={"model": "provider-model", "messages": []},
    )

    await _capture_provider_http_request(request)
    await _capture_provider_http_response(httpx.Response(429, request=request))

    assert requests == [
        (
            {"model": "provider-model", "messages": []},
            "https://example.test/v1/chat/completions",
        )
    ]
    assert responses == [(None, "HTTP 429")]


class FakeDump:
    def __init__(self, **kwargs: Any) -> None:
        for key, value in kwargs.items():
            setattr(self, key, value)

    def model_dump(self, exclude_none: bool = False) -> dict[str, Any]:
        data = dict(self.__dict__)
        if exclude_none:
            data = {key: value for key, value in data.items() if value is not None}
        return data


class FakeToolCallDelta(FakeDump):
    pass


class FakeDelta(FakeDump):
    def __init__(
        self,
        *,
        content: str | None = None,
        tool_calls: list[FakeToolCallDelta] | None = None,
        model_extra: dict[str, Any] | None = None,
        reasoning_content: str | None = None,
    ) -> None:
        super().__init__(
            content=content,
            tool_calls=tool_calls,
            model_extra=model_extra or {},
            reasoning_content=reasoning_content,
        )


class FakeChoice(FakeDump):
    pass


class FakeUsage(FakeDump):
    pass


class FakeStream:
    def __init__(self, chunks: list[Any]) -> None:
        self._chunks = chunks

    def __aiter__(self):
        self._iter = iter(self._chunks)
        return self

    async def __anext__(self):
        try:
            return next(self._iter)
        except StopIteration as exc:
            raise StopAsyncIteration from exc


def _fake_chunk(
    *,
    content: str | None = None,
    reasoning: str | None = None,
    reasoning_details: list[dict[str, Any]] | None = None,
    finish_reason: str | None = None,
    usage: FakeUsage | None = None,
) -> Any:
    delta = FakeDelta(
        content=content,
        model_extra={
            **({"reasoning": reasoning} if reasoning is not None else {}),
            **({"reasoning_details": reasoning_details} if reasoning_details else {}),
        },
    )
    return SimpleNamespace(
        choices=[FakeChoice(delta=delta, finish_reason=finish_reason)],
        usage=usage,
    )


def _fake_tool_chunk(
    *,
    index: int = 0,
    tool_call_id: str | None = None,
    name: str | None = None,
    arguments: str | None = None,
    finish_reason: str | None = None,
) -> Any:
    delta = FakeDelta(
        tool_calls=[
            FakeToolCallDelta(
                index=index,
                id=tool_call_id,
                type="function" if tool_call_id is not None else None,
                function=FakeDump(name=name, arguments=arguments),
            )
        ]
    )
    return SimpleNamespace(
        choices=[FakeChoice(delta=delta, finish_reason=finish_reason)],
        usage=None,
    )


def _install_fake_openai(
    monkeypatch: pytest.MonkeyPatch,
    chunks: list[Any],
    create_calls: list[dict[str, Any]],
    client_headers: list[dict[str, Any]],
) -> None:
    class FakeCompletions:
        async def create(self, **kwargs: Any) -> FakeStream:
            create_calls.append(kwargs)
            return FakeStream(chunks)

    class FakeChat:
        def __init__(self) -> None:
            self.completions = FakeCompletions()

    class FakeAsyncOpenAI:
        def __init__(self, **kwargs: Any) -> None:
            client_headers.append(kwargs)
            self.chat = FakeChat()

    monkeypatch.setattr("blade_agent.host.llm.client.AsyncOpenAI", FakeAsyncOpenAI)


def _install_fake_async_client(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeAsyncClient:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

        async def __aenter__(self) -> FakeAsyncClient:
            return self

        async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
            return None

    monkeypatch.setattr(
        "blade_agent.host.llm.client.httpx.AsyncClient", FakeAsyncClient
    )


async def _fake_supports_image_input_async(profile: LLMProfile) -> bool:
    del profile
    return True


@pytest.mark.asyncio
async def test_chat_completion_stream_posts_prepared_body_directly() -> None:
    class DirectStream(FakeStream):
        def __init__(self) -> None:
            super().__init__([{"choices": []}])
            self.closed = False

        async def close(self) -> None:
            self.closed = True

    stream = DirectStream()
    calls: list[dict[str, Any]] = []

    class DirectClient:
        async def post(self, path: str, **options: Any) -> DirectStream:
            calls.append({"path": path, **options})
            return stream

    async with _chat_completion_stream(
        DirectClient(),  # type: ignore[arg-type]
        {"model": "mock", "messages": [{"role": "user", "content": "hi"}]},
        {"extra_body": {"thinking": {"type": "disabled"}}},
    ) as response:
        assert [chunk async for chunk in response] == [{"choices": []}]
        assert stream.closed is False

    assert stream.closed is True
    assert calls == [
        {
            "path": "/chat/completions",
            "cast_to": dict,
            "body": {
                "model": "mock",
                "messages": [{"role": "user", "content": "hi"}],
                "thinking": {"type": "disabled"},
            },
            "stream": True,
            "stream_cls": llm_client._DictChatCompletionStream,
        }
    ]


def test_prepare_messages_openrouter_replays_reasoning_content_with_tool_calls() -> (
    None
):
    """OpenRouter + thinking 要求历史中 assistant tool_calls 消息带 reasoning_content。"""
    compat = resolve_compat(
        "deepseek/deepseek-chat-v3-0324",
        "https://openrouter.ai/api/v1",
        "",
    )
    messages = [
        {
            "role": "assistant",
            "content": "",
            "_reasoning": "plan: list files first",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "bash", "arguments": "{}"},
                }
            ],
        }
    ]
    prepared = _prepare_messages_for_request(messages, compat)
    assert prepared[0]["reasoning_content"] == "plan: list files first"
    assert "reasoning" not in prepared[0]
    assert "_reasoning" not in prepared[0]


def test_prepare_messages_openrouter_tool_calls_without_reasoning_gets_empty_reasoning_content() -> (
    None
):
    compat = resolve_compat(
        "deepseek/deepseek-chat-v3-0324",
        "https://openrouter.ai/api/v1",
        "",
    )
    messages = [
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "bash", "arguments": "{}"},
                }
            ],
        }
    ]
    prepared = _prepare_messages_for_request(messages, compat)
    assert prepared[0].get("reasoning_content") == ""


def test_resolve_compat_moonshot_official_base_enables_reasoning_replay() -> None:
    c = resolve_compat("kimi-k2-5-001", "https://api.moonshot.cn/v1", "")
    assert c.family == "moonshot-official"
    assert c.thinking_request_format == "none"
    assert c.requires_reasoning_replay is True
    assert c.replay_assistant_reasoning_content is True


def test_resolve_compat_deepseek_official_base_enables_reasoning_replay() -> None:
    c = resolve_compat("deepseek-chat", "https://api.deepseek.com/v1", "")
    assert c.family == "deepseek-official"
    assert c.thinking_request_format == "deepseek_thinking"
    assert c.requires_reasoning_replay is True
    assert c.replay_assistant_reasoning_content is True


def test_explicit_thinking_format_overrides_detection_without_losing_replay_rules() -> (
    None
):
    c = resolve_compat(
        "deepseek-chat",
        "https://api.deepseek.com/v1",
        "",
        thinking_request_format="qwen_enable_thinking",
    )

    assert c.family == "deepseek-official"
    assert c.thinking_request_format == "qwen_enable_thinking"
    assert c.requires_reasoning_replay is True
    assert c.replay_assistant_reasoning_content is True


@pytest.mark.parametrize(
    ("request_format", "expected_family", "replays_details"),
    [
        ("openrouter_reasoning", "openrouter", True),
        ("sglang_chat_template", "sglang-qwen", False),
    ],
)
def test_explicit_provider_format_supplies_replay_rules_for_unknown_endpoint(
    request_format: ThinkingRequestFormat,
    expected_family: str,
    replays_details: bool,
) -> None:
    c = resolve_compat(
        "proxy-model",
        "https://llm-proxy.example.com/v1",
        thinking_request_format=request_format,
    )

    assert c.family == expected_family
    assert c.thinking_request_format == request_format
    assert c.requires_reasoning_replay is True
    assert c.replay_assistant_reasoning_content is True
    assert c.replay_reasoning_details is replays_details


def test_openrouter_endpoint_protocol_wins_over_underlying_model_name() -> None:
    c = resolve_compat(
        "qwen/qwen3-235b-a22b-thinking-2507",
        "https://openrouter.ai/api/v1",
        "",
    )

    assert c.family == "openrouter"
    assert c.thinking_request_format == "openrouter_reasoning"


@pytest.mark.parametrize(
    ("model", "api_base", "expected_format"),
    [
        ("gpt-5", "https://api.openai.com/v1", "openai_reasoning_effort"),
        ("gpt-5-chat-latest", "https://api.openai.com/v1", "none"),
        ("gpt-5.1-chat-latest", "https://api.openai.com/v1", "none"),
        ("gpt-4.1", "https://api.openai.com/v1", "none"),
        ("gpt-4o", "https://api.openai.com/v1", "none"),
        ("deepseek-chat", "https://api.deepseek.com/v1", "deepseek_thinking"),
        ("glm-4.5", "https://api.z.ai/api/paas/v4", "zai_thinking"),
        (
            "qwen3.5-plus",
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "qwen_enable_thinking",
        ),
        (
            "openai/gpt-oss-120b",
            "https://api.together.xyz/v1",
            "together_reasoning",
        ),
    ],
)
def test_resolve_compat_detects_thinking_format_from_official_endpoint(
    model: str,
    api_base: str,
    expected_format: ThinkingRequestFormat,
) -> None:
    assert resolve_compat(model, api_base).thinking_request_format == expected_format


@pytest.mark.parametrize(
    ("request_format", "enabled", "expected_extra_body", "expected_kwargs"),
    [
        ("none", True, {}, {}),
        (
            "openai_reasoning_effort",
            True,
            {},
            {"reasoning_effort": "medium"},
        ),
        (
            "openai_reasoning_effort",
            False,
            {},
            {"reasoning_effort": "none"},
        ),
        (
            "openrouter_reasoning",
            True,
            {"reasoning": {"effort": "medium"}},
            {},
        ),
        (
            "openrouter_reasoning",
            False,
            {"reasoning": {"effort": "none"}},
            {},
        ),
        (
            "together_reasoning",
            True,
            {"reasoning": {"enabled": True}},
            {},
        ),
        (
            "together_reasoning",
            False,
            {"reasoning": {"enabled": False}},
            {},
        ),
        (
            "deepseek_thinking",
            True,
            {"thinking": {"type": "enabled"}},
            {},
        ),
        (
            "deepseek_thinking",
            False,
            {"thinking": {"type": "disabled"}},
            {},
        ),
        (
            "zai_thinking",
            True,
            {"thinking": {"type": "enabled", "clear_thinking": False}},
            {},
        ),
        (
            "qwen_enable_thinking",
            False,
            {"enable_thinking": False},
            {},
        ),
        (
            "sglang_chat_template",
            False,
            {
                "chat_template_kwargs": {
                    "enable_thinking": False,
                    "preserve_thinking": True,
                }
            },
            {},
        ),
        (
            "sglang_chat_template",
            True,
            {
                "chat_template_kwargs": {
                    "enable_thinking": True,
                    "preserve_thinking": True,
                }
            },
            {},
        ),
    ],
)
def test_build_thinking_params_maps_user_switch_to_provider_request(
    request_format: ThinkingRequestFormat,
    enabled: bool,
    expected_extra_body: dict[str, Any],
    expected_kwargs: dict[str, Any],
) -> None:
    compat = OpenAICompat(thinking_request_format=request_format)

    assert compat.build_thinking_params(enabled) == (
        expected_extra_body,
        expected_kwargs,
    )


def test_prepare_messages_moonshot_official_replays_reasoning_content() -> None:
    compat = resolve_compat("kimi-k2-5-001", "https://api.moonshot.cn/v1", "")
    messages = [
        {
            "role": "assistant",
            "content": "",
            "_reasoning": "think",
            "tool_calls": [
                {
                    "id": "c1",
                    "type": "function",
                    "function": {"name": "bash", "arguments": "{}"},
                }
            ],
        }
    ]
    prepared = _prepare_messages_for_request(messages, compat)
    assert prepared[0]["reasoning_content"] == "think"


def test_prepare_messages_zai_replays_reasoning_content_for_preserved_thinking() -> (
    None
):
    compat = resolve_compat("glm-4.7", "https://api.z.ai/api/paas/v4")
    prepared = _prepare_messages_for_request(
        [
            {
                "role": "assistant",
                "content": "",
                "_reasoning": "think",
                "tool_calls": [{"id": "call-1"}],
            }
        ],
        compat,
    )

    assert prepared[0]["reasoning_content"] == "think"


def test_dashscope_qwen_does_not_replay_reasoning_but_kimi_does() -> None:
    base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"

    assert resolve_compat("qwen3.7-plus", base_url).requires_reasoning_replay is False
    kimi = resolve_compat("kimi/kimi-k2.6", base_url)
    assert kimi.family == "dashscope-kimi"
    assert kimi.replay_assistant_reasoning_content is True


def test_prepare_history_replays_reasoning_for_provider_override() -> None:
    client = OpenAICompatLLMClient(
        LLMProfile(model="openai/gpt-5", api_base="https://api.example.com")
    )
    messages = [
        {
            "role": "assistant",
            "content": "final answer",
            "_reasoning": "hidden thought",
            "_reasoning_details": [
                {"type": "reasoning.text", "text": "hidden thought"}
            ],
            "_usage": {"total_tokens": 1},
        }
    ]

    prepared = client.prepare_history(
        messages,
        config=LLMRequestConfig(model="z-ai/glm-4.6", enable_thinking=True),
    )

    assert prepared[0]["reasoning_content"] == "hidden thought"
    assert "reasoning" not in prepared[0]
    assert "reasoning_details" not in prepared[0]
    assert "_reasoning" not in prepared[0]
    assert "_reasoning_details" not in prepared[0]


def test_prepare_history_sanitizes_failed_partial_assistant_for_next_turn() -> None:
    client = OpenAICompatLLMClient(
        LLMProfile(model="openai/gpt-5", api_base="https://api.example.com")
    )

    prepared = client.prepare_history(
        [
            {
                "role": "assistant",
                "content": "已经处理了一半",
                "_reasoning": "正在分析",
                "_blocks": [
                    {"type": "thinking", "thinking": "正在分析"},
                    {"type": "text", "text": "已经处理了一半"},
                ],
                "_error": True,
            },
            {"role": "user", "content": "请继续"},
        ]
    )

    assert prepared == [
        {"role": "assistant", "content": "已经处理了一半"},
        {"role": "user", "content": "请继续"},
    ]


def test_prepare_history_sanitizes_interrupted_partial_assistant_for_next_turn() -> (
    None
):
    client = OpenAICompatLLMClient(
        LLMProfile(model="openai/gpt-5", api_base="https://api.example.com")
    )

    prepared = client.prepare_history(
        [
            {
                "role": "assistant",
                "content": "已经处理了一半",
                "_reasoning": "正在分析",
                "_blocks": [
                    {"type": "thinking", "thinking": "正在分析"},
                    {"type": "text", "text": "已经处理了一半"},
                ],
                "_interrupted": True,
            },
            {"role": "user", "content": "请继续"},
        ]
    )

    assert prepared == [
        {"role": "assistant", "content": "已经处理了一半"},
        {"role": "user", "content": "请继续"},
    ]


def test_prepare_messages_strips_observability_metadata_from_provider_wire() -> None:
    prepared = _prepare_messages_for_request(
        [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {"name": "Write", "arguments": "{}"},
                    }
                ],
                "_first_token_ms": 120,
                "_stream_duration_ms": 340,
            },
            {
                "role": "tool",
                "tool_call_id": "call-1",
                "content": "done",
                "_ran_in_parallel": True,
            },
        ],
        OpenAICompat(),
    )

    assert prepared == [
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "Write", "arguments": "{}"},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call-1", "content": "done"},
    ]


def test_prepare_history_uses_runtime_text_only_override_to_strip_images() -> None:
    model_capabilities.clear_model_capability_overrides()
    model_capabilities.mark_model_text_only("https://api.example.com/v1", "text-model")
    client = OpenAICompatLLMClient(
        LLMProfile(model="text-model", api_base="https://api.example.com/v1")
    )
    messages = [
        {
            "role": "user",
            "_image_part_indices": [1],
            "content": [
                {"type": "text", "text": "describe"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,AAA"},
                },
            ],
        }
    ]

    prepared = client.prepare_history(messages)

    assert prepared[0]["content"][-1] == {
        "type": "text", "text": "[image removed: model does not support vision]",
    }
    prepared[0]["content"] = prepared[0]["content"][:-1]
    assert prepared == [
        {"role": "user", "content": [{"type": "text", "text": "describe"}]}
    ]


def test_prepare_history_does_not_fetch_model_capabilities(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    model_capabilities.clear_model_capability_overrides()
    client = OpenAICompatLLMClient(
        LLMProfile(model="vision-model", api_base="https://api.example.com/v1")
    )
    monkeypatch.setattr(
        "blade_agent.host.llm.client.fetch_model_capabilities",
        lambda **kwargs: pytest.fail(
            "prepare_history must not fetch model capabilities"
        ),
    )
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "describe"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,AAA"},
                },
            ],
        }
    ]

    prepared = client.prepare_history(messages)

    assert prepared == messages


def test_prepare_history_normalizes_adjacent_users_and_strips_internal_fields() -> None:
    client = OpenAICompatLLMClient(LLMProfile(model="mock"))
    internal = {
        "_entry_id": "entry-1",
        "_context": {"kind": "runtime"},
        "_decision_trace": {"assembly": "trace"},
        "source": {"kind": "context"},
        "display": {"title": "内部展示"},
        "revision": "revision-1",
    }

    prepared = client.prepare_history(
        [
            {"role": "user", "content": "context", **internal},
            {"role": "user", "content": "request", "_entry_id": "entry-2"},
        ]
    )

    assert prepared == [{"role": "user", "content": "context\n\nrequest"}]


def test_repair_messages_recomputes_image_indices_after_user_merge() -> None:
    messages = [
        {
            "role": "user",
            "_entry_id": "ctx-1",
            "content": [
                {"type": "text", "text": "context"},
                {"type": "image_url", "image_url": {"url": "https://example.test/a"}},
            ],
            "_image_part_indices": [1],
        },
        {
            "role": "user",
            "_entry_id": "user-1",
            "content": [
                {"type": "text", "text": "request"},
                {"type": "image_url", "image_url": {"url": "https://example.test/b"}},
            ],
            "_image_part_indices": [1],
        },
    ]

    repaired, repairs = repair_messages(messages)

    assert repaired[0]["_image_part_indices"] == [1, 3]
    assert repairs[0].as_dict() == {
        "kind": "user_messages_merged",
        "detail": "合并相邻的 2 条用户消息",
        "source_entry_ids": ["ctx-1", "user-1"],
        "output_index": 0,
    }


def test_fresh_runtime_override_beats_resolved_profile_vision(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    model_capabilities.clear_model_capability_overrides()
    model_capabilities.mark_model_text_only(
        "https://api.example.com/v1",
        "BladeAI/blade-max",
    )
    monkeypatch.setattr(
        "blade_agent.host.llm.client.fetch_model_capabilities",
        lambda **kwargs: pytest.fail("runtime override must skip metadata"),
    )
    client = OpenAICompatLLMClient(
        LLMProfile(
            model="BladeAI/blade-max",
            api_base="https://api.example.com/v1",
            supports_vision=True,
            model_capabilities_resolved=True,
        )
    )

    try:
        assert _profile_supports_image_input(client._resolve_profile(None)) is False
    finally:
        model_capabilities.clear_model_capability_overrides()


def test_resolved_profile_vision_override_skips_gateway_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "blade_agent.host.llm.client.fetch_model_capabilities",
        lambda **kwargs: pytest.fail("resolved profile must be authoritative"),
    )
    client = OpenAICompatLLMClient(
        LLMProfile(
            model="BladeAI/blade-max",
            api_base="https://api.example.com/v1",
            supports_vision=True,
            model_capabilities_resolved=True,
        )
    )

    assert _profile_supports_image_input(client._resolve_profile(None)) is True


def test_request_model_change_resets_resolved_capabilities() -> None:
    profile = LLMProfile(
        model="resolved-model",
        model_capabilities_resolved=True,
    )

    changed = profile.with_request(LLMRequestConfig(model="other-model"))

    assert changed.model == "other-model"
    assert changed.model_capabilities_resolved is False


def test_build_request_kwargs_maps_provider_specific_thinking() -> None:
    profile = LLMProfile(
        model="minimax/minimax-m2.5",
        api_base="https://openrouter.ai/api/v1",
        enable_thinking=True,
    )
    kwargs, request_options = _build_request_kwargs(
        profile,
        [{"role": "user", "content": "hi"}],
        None,
        resolve_compat(profile.model, profile.api_base, profile.backend),
    )

    assert kwargs["stream_options"] == {"include_usage": True}
    assert request_options["extra_body"] == {"reasoning": {"effort": "medium"}}


def test_build_request_kwargs_off_uses_dialect_off_mode_not_the_level_map() -> None:
    """``off`` 是开关语义：不查档位映射表，按方言自己的关法发请求。"""
    profile = LLMProfile(
        model="model-a",
        api_base="https://openrouter.ai/api/v1",
        dialect="openrouter",
        enable_thinking=True,
        reasoning_level="off",
        reasoning_effort_map={"low": "low", "high": "high"},
    )

    _kwargs, request_options = _build_request_kwargs(
        profile,
        [{"role": "user", "content": "hi"}],
        None,
        resolve_compat(profile.model, profile.api_base, profile.backend),
    )

    # OpenRouter 只有 effort 一个旋钮，因此关 = effort none（即使映射表里没有 off）。
    assert request_options["extra_body"] == {"reasoning": {"effort": "none"}}


def test_build_request_kwargs_off_sends_explicit_disable_for_boolean_dialects() -> None:
    """DeepSeek 这类有明确关闭开关的方言，关掉时发送 disabled 而不是 effort。"""
    profile = LLMProfile(
        model="deepseek-v4-flash",
        api_base="https://api.deepseek.com",
        dialect="deepseek-official",
        enable_thinking=True,
        reasoning_level="off",
        reasoning_effort_map={"high": "high", "max": "max"},
    )

    kwargs, request_options = _build_request_kwargs(
        profile,
        [{"role": "user", "content": "hi"}],
        None,
        resolve_compat(profile.model, profile.api_base, profile.backend),
    )

    assert request_options["extra_body"] == {"thinking": {"type": "disabled"}}
    assert "reasoning_effort" not in kwargs


@pytest.mark.parametrize("level", ["medium", "xhigh"])
def test_build_request_kwargs_rejects_null_or_unmapped_model_level(level: str) -> None:
    profile = LLMProfile(
        model="model-a",
        api_base="https://openrouter.ai/api/v1",
        dialect="openrouter",
        enable_thinking=True,
        reasoning_level=level,
        reasoning_effort_map={"off": None, "low": "low", "high": "high"},
    )

    with pytest.raises(RuntimeError, match="当前不支持思考档位"):
        _build_request_kwargs(
            profile,
            [{"role": "user", "content": "hi"}],
            None,
            resolve_compat(profile.model, profile.api_base, profile.backend),
        )


def test_build_request_kwargs_rejects_off_when_probe_found_thinking_mandatory() -> None:
    """探测确认服务端强制思考后，选「关」不得发出被拒绝的关闭参数。

    这是 ``off`` 绕过映射表后必须补上的保护：结论落在模型级
    ``thinking_off_mode=unsupported`` 上，请求编译要据此拒绝。
    """
    profile = LLMProfile(
        model="deepseek-v4-flash",
        api_base="https://api.deepseek.com",
        dialect="deepseek-official",
        enable_thinking=True,
        reasoning_level="off",
        thinking_off_mode="unsupported",
    )

    with pytest.raises(RuntimeError, match="不支持关闭思考"):
        _build_request_kwargs(
            profile,
            [{"role": "user", "content": "hi"}],
            None,
            resolve_compat(
                profile.model,
                profile.api_base,
                profile.backend,
                thinking_off_mode=profile.thinking_off_mode,
            ),
        )


def test_build_request_kwargs_rejects_off_for_dialects_without_a_closing_switch() -> None:
    """无法发送关闭开关的方言（omit）也不能静默接受 off。

    否则请求体里什么都不发，用户以为关了思考，实际服务端默认行为照旧。
    """
    profile = LLMProfile(
        model="model-a",
        api_base="https://unknown-proxy.example/v1",
        dialect="default",
        enable_thinking=True,
        reasoning_level="off",
    )

    with pytest.raises(RuntimeError, match="不支持关闭思考"):
        _build_request_kwargs(
            profile,
            [{"role": "user", "content": "hi"}],
            None,
            resolve_compat(profile.model, profile.api_base, profile.backend),
        )


def test_prepare_messages_strips_images_for_non_vision_models() -> None:
    compat = OpenAICompat(supports_image_input=False)
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "describe"},
                {
                    "type": "image_url",
                    "image_url": {"url": "https://example.com/a.png"},
                },
            ],
        }
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert prepared[0]["content"][-1] == {
        "type": "text", "text": "[image removed: model does not support vision]",
    }
    prepared[0]["content"] = prepared[0]["content"][:-1]
    assert prepared[0]["content"] == [{"type": "text", "text": "describe"}]


def test_prepare_messages_strips_images_by_recorded_indices_for_text_models() -> None:
    compat = OpenAICompat(supports_image_input=False)
    messages = [
        {
            "role": "user",
            "_image_part_indices": [1],
            "content": [
                {"type": "text", "text": "describe"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,AAA"},
                },
                {"type": "text", "text": "after"},
            ],
        }
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert prepared[0]["content"][-1] == {
        "type": "text", "text": "[image removed: model does not support vision]",
    }
    prepared[0]["content"] = prepared[0]["content"][:-1]
    assert prepared == [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "describe"},
                {"type": "text", "text": "after"},
            ],
        }
    ]


def test_prepare_messages_falls_back_to_scan_when_image_indices_are_stale() -> None:
    compat = OpenAICompat(supports_image_input=False)
    messages = [
        {
            "role": "user",
            "_image_part_indices": [0],
            "content": [
                {"type": "text", "text": "describe"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,AAA"},
                },
            ],
        }
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert prepared[0]["content"][-1] == {
        "type": "text", "text": "[image removed: model does not support vision]",
    }
    prepared[0]["content"] = prepared[0]["content"][:-1]
    assert prepared == [
        {"role": "user", "content": [{"type": "text", "text": "describe"}]}
    ]


def test_prepare_messages_removes_image_indices_for_vision_models() -> None:
    compat = OpenAICompat(supports_image_input=True)
    messages = [
        {
            "role": "user",
            "_image_part_indices": [1],
            "content": [
                {"type": "text", "text": "describe"},
                {
                    "type": "image_url",
                    "image_url": {"url": "https://example.com/a.png"},
                },
            ],
        }
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert prepared == [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "describe"},
                {
                    "type": "image_url",
                    "image_url": {"url": "https://example.com/a.png"},
                },
            ],
        }
    ]


def test_prepare_messages_strips_persisted_tool_display_name_from_wire() -> None:
    messages = [
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "display_name": "执行命令",
                    "function": {"name": "Bash", "arguments": "{}"},
                }
            ],
        }
    ]

    prepared = _prepare_messages_for_request(messages, OpenAICompat())

    assert prepared[0]["tool_calls"] == [
        {
            "id": "call-1",
            "type": "function",
            "function": {"name": "Bash", "arguments": "{}"},
        }
    ]
    assert messages[0]["tool_calls"][0]["display_name"] == "执行命令"


def test_prepare_messages_user_message_mode_keeps_tool_results_contiguous() -> None:
    compat = OpenAICompat(
        supports_image_input=True,
        tool_result_image_mode="user_message",
    )
    messages = [
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "call-1"}, {"id": "call-2"}],
        },
        {
            "role": "tool",
            "tool_call_id": "call-1",
            "content": [
                {"type": "text", "text": "tool-1 done"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,AAA"},
                },
            ],
        },
        {
            "role": "tool",
            "tool_call_id": "call-2",
            "content": [
                {"type": "text", "text": "tool-2 done"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,BBB"},
                },
            ],
        },
        {"role": "assistant", "content": "final"},
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert [msg["role"] for msg in prepared] == [
        "assistant",
        "tool",
        "tool",
        "user",
        "assistant",
    ]
    assert prepared[1]["tool_call_id"] == "call-1"
    assert prepared[1]["content"] == "tool-1 done"
    assert prepared[2]["tool_call_id"] == "call-2"
    assert prepared[2]["content"] == "tool-2 done"
    assert prepared[3]["content"][0] == {
        "type": "text",
        "text": TOOL_IMAGE_OBSERVATION_REMINDER,
    }
    assert [part["image_url"]["url"] for part in prepared[3]["content"][1:]] == [
        "data:image/png;base64,AAA",
        "data:image/png;base64,BBB",
    ]


def test_prepare_messages_user_message_mode_marks_trailing_tool_image_as_observation() -> (
    None
):
    compat = OpenAICompat(
        supports_image_input=True,
        tool_result_image_mode="user_message",
    )
    messages = [
        {"role": "assistant", "content": "成功了！让我验证成片效果："},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "call-verify"}]},
        {
            "role": "tool",
            "tool_call_id": "call-verify",
            "content": [
                {"type": "text", "text": "已读取图片: verify_001.jpg"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,AAA"},
                },
            ],
        },
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert [msg["role"] for msg in prepared] == [
        "assistant",
        "assistant",
        "tool",
        "user",
    ]
    assert prepared[-1]["content"][0] == {
        "type": "text",
        "text": TOOL_IMAGE_OBSERVATION_REMINDER,
    }


def test_prepare_messages_strips_internal_tool_metadata() -> None:
    compat = OpenAICompat()
    messages = [
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "demo_tool", "arguments": "{}"},
                }
            ],
        },
        {
            "role": "tool",
            "tool_call_id": "call-1",
            "name": "skill_dynamic:demo:demo_tool",
            "content": "ok",
            "_skill_origin": {"skill_id": "demo", "tool_name": "demo_tool"},
            "_duration_ms": 12,
        },
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert prepared[1] == {"role": "tool", "tool_call_id": "call-1", "content": "ok"}


def test_prepare_messages_sanitizes_malformed_tool_call_arguments() -> None:
    compat = OpenAICompat()
    raw_arguments = '{"command":"pwd",'
    messages = [
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "Bash", "arguments": raw_arguments},
                }
            ],
        }
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    arguments = prepared[0]["tool_calls"][0]["function"]["arguments"]
    sanitized = json.loads(arguments)
    assert sanitized["original_malformed_arguments"] == raw_arguments
    assert "JSON 格式错误" in sanitized["error"]


@pytest.mark.asyncio
async def test_complete_uses_per_request_config_without_cross_session_leak(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    create_calls: list[dict[str, Any]] = []
    client_headers: list[dict[str, Any]] = []
    _install_fake_openai(
        monkeypatch,
        [
            _fake_chunk(
                content="hello", finish_reason="stop", usage=FakeUsage(total_tokens=3)
            ),
        ],
        create_calls,
        client_headers,
    )
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )

    client = OpenAICompatLLMClient(
        LLMProfile(
            model="openai/gpt-5",
            api_base="https://api.example.com/v1",
            api_key="base-key",
            extra_headers={"X-Base": "1"},
            enable_thinking=True,
        )
    )

    await client.complete(
        [{"role": "user", "content": "first"}],
        config=LLMRequestConfig(
            model="qwen/qwen3-vl-8b-thinking",
            enable_thinking=False,
            extra_headers={"X-Trace": "a"},
        ),
    )
    await client.complete([{"role": "user", "content": "second"}])

    assert create_calls[0]["model"] == "qwen/qwen3-vl-8b-thinking"
    assert create_calls[0]["extra_body"] == {"enable_thinking": False}
    assert client_headers[0]["default_headers"] == {"X-Base": "1", "X-Trace": "a"}

    assert create_calls[1]["model"] == "openai/gpt-5"
    assert client_headers[1]["default_headers"] == {"X-Base": "1"}


@pytest.mark.asyncio
async def test_complete_offloads_image_capability_lookup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    create_calls: list[dict[str, Any]] = []
    client_headers: list[dict[str, Any]] = []
    to_thread_calls: list[object] = []
    _install_fake_openai(
        monkeypatch,
        [
            _fake_chunk(
                content="hello", finish_reason="stop", usage=FakeUsage(total_tokens=3)
            ),
        ],
        create_calls,
        client_headers,
    )
    _install_fake_async_client(monkeypatch)

    async def fake_to_thread(func, /, *args, **kwargs):
        to_thread_calls.append(func)
        return True

    monkeypatch.setattr(llm_client.asyncio, "to_thread", fake_to_thread)

    client = OpenAICompatLLMClient(
        LLMProfile(
            model="openai/gpt-5",
            api_base="https://api.example.com/v1",
            api_key="base-key",
        )
    )

    await client.complete([{"role": "user", "content": "hello"}])

    assert create_calls[0]["model"] == "openai/gpt-5"
    assert to_thread_calls == [llm_client._profile_supports_image_input]


@pytest.mark.asyncio
async def test_complete_preserves_reasoning_details_for_tool_call_replay(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    create_calls: list[dict[str, Any]] = []
    client_headers: list[dict[str, Any]] = []
    _install_fake_openai(
        monkeypatch,
        [
            _fake_chunk(
                content="done",
                reasoning="think",
                reasoning_details=[{"type": "reasoning.text", "text": "think"}],
                finish_reason="stop",
                usage=FakeUsage(total_tokens=3),
            ),
        ],
        create_calls,
        client_headers,
    )
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )

    client = OpenAICompatLLMClient(
        LLMProfile(
            model="deepseek/deepseek-v4-pro",
            api_base="https://openrouter.ai/api/v1",
            api_key="k",
        )
    )

    result = await client.complete([{"role": "user", "content": "hi"}])

    assert result["_reasoning"] == "think"
    assert result["_reasoning_details"] == [{"type": "reasoning.text", "text": "think"}]
    assert result["_blocks"][0] == {"type": "thinking", "thinking": "think"}


def test_prepare_messages_replays_openrouter_reasoning_details_without_rewriting() -> (
    None
):
    compat = resolve_compat(
        "anthropic/claude-sonnet-4.5",
        "https://openrouter.ai/api/v1",
    )
    details = [
        {
            "type": "reasoning.encrypted",
            "data": "opaque-data",
            "id": "reasoning-1",
            "format": "anthropic-claude-v1",
            "index": 0,
        }
    ]

    prepared = _prepare_messages_for_request(
        [
            {
                "role": "assistant",
                "content": "",
                "_reasoning": "visible summary",
                "_reasoning_details": details,
                "tool_calls": [{"id": "call-1"}],
            }
        ],
        compat,
    )

    assert prepared[0]["reasoning_details"] == details
    assert "reasoning" not in prepared[0]
    assert "reasoning_content" not in prepared[0]
    assert "_reasoning_details" not in prepared[0]


def test_prepare_messages_merges_legacy_openrouter_reasoning_detail_fragments() -> None:
    compat = resolve_compat(
        "anthropic/claude-sonnet-4.6",
        "https://openrouter.ai/api/v1",
    )

    prepared = _prepare_messages_for_request(
        [
            {
                "role": "assistant",
                "content": "done",
                "_reasoning_details": [
                    {
                        "type": "reasoning.text",
                        "text": "think",
                        "format": "anthropic-claude-v1",
                        "index": 0,
                    },
                    {
                        "type": "reasoning.text",
                        "signature": "signed",
                        "format": "anthropic-claude-v1",
                        "index": 0,
                    },
                ],
            }
        ],
        compat,
    )

    assert prepared[0]["reasoning_details"] == [
        {
            "type": "reasoning.text",
            "text": "think",
            "signature": "signed",
            "format": "anthropic-claude-v1",
            "index": 0,
        }
    ]


@pytest.mark.asyncio
async def test_complete_merges_streamed_reasoning_text_and_signature(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_fake_openai(
        monkeypatch,
        [
            _fake_chunk(
                reasoning="think",
                reasoning_details=[
                    {
                        "type": "reasoning.text",
                        "text": "think",
                        "format": "anthropic-claude-v1",
                        "index": 0,
                    }
                ],
            ),
            _fake_chunk(
                content="done",
                reasoning_details=[
                    {
                        "type": "reasoning.text",
                        "signature": "signed",
                        "format": "anthropic-claude-v1",
                        "index": 0,
                    }
                ],
                finish_reason="stop",
            ),
        ],
        [],
        [],
    )
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )
    client = OpenAICompatLLMClient(
        LLMProfile(
            model="anthropic/claude-sonnet-4.6",
            api_base="https://openrouter.ai/api/v1",
            api_key="k",
        )
    )

    result = await client.complete([{"role": "user", "content": "hi"}])

    assert result["_reasoning_details"] == [
        {
            "type": "reasoning.text",
            "text": "think",
            "signature": "signed",
            "format": "anthropic-claude-v1",
            "index": 0,
        }
    ]


@pytest.mark.asyncio
async def test_complete_uses_reasoning_details_text_when_plain_field_is_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_fake_openai(
        monkeypatch,
        [
            _fake_chunk(
                content="done",
                reasoning_details=[
                    {"type": "reasoning.summary", "summary": "summary"},
                    {"type": "reasoning.text", "text": " details"},
                ],
                finish_reason="stop",
            )
        ],
        [],
        [],
    )
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )

    result = await OpenAICompatLLMClient(
        LLMProfile(
            model="anthropic/claude-sonnet-4.5",
            api_base="https://openrouter.ai/api/v1",
            api_key="k",
        )
    ).complete([{"role": "user", "content": "hi"}])

    assert result["_reasoning"] == "summary details"
    assert result["_blocks"][0] == {
        "type": "thinking",
        "thinking": "summary details",
    }


@pytest.mark.asyncio
async def test_complete_streams_tool_call_argument_deltas(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    create_calls: list[dict[str, Any]] = []
    client_headers: list[dict[str, Any]] = []
    observed_tool_events: list[Any] = []
    _install_fake_openai(
        monkeypatch,
        [
            _fake_tool_chunk(
                tool_call_id="call-1",
                name="Write",
                arguments="{",
            ),
            # Some compatible providers repeat the function name on later chunks.
            # The semantic created callback must still fire only once per index.
            _fake_tool_chunk(name="Write", arguments='"file_path":"demo.py",'),
            _fake_tool_chunk(arguments='"content":"print(1)"}'),
            _fake_tool_chunk(arguments="", finish_reason="tool_calls"),
        ],
        create_calls,
        client_headers,
    )
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )

    client = OpenAICompatLLMClient(
        LLMProfile(
            model="qwen3.5-122b-int4",
            api_base="http://127.0.0.1:30001/v1",
            api_key="k",
        )
    )

    result = await client.complete(
        [{"role": "user", "content": "write file"}],
        on_tool_call_created=observed_tool_events.append,
    )

    assert result["_finish_reason"] == "tool_calls"
    assert result["tool_calls"] == [
        {
            "id": "call-1",
            "type": "function",
            "function": {
                "name": "Write",
                "arguments": '{"file_path":"demo.py","content":"print(1)"}',
            },
        }
    ]
    assert result["_blocks"][-1] == {
        "type": "tool_call",
        "id": "call-1",
        "name": "Write",
        "arguments": '{"file_path":"demo.py","content":"print(1)"}',
    }
    assert len(observed_tool_events) == 4
    assert observed_tool_events[0].function.name == "Write"
    assert observed_tool_events[1]["arguments_delta"] == "{"
    assert observed_tool_events[2]["arguments_delta"] == '"file_path":"demo.py",'
    assert observed_tool_events[3]["arguments_delta"] == '"content":"print(1)"}'


@pytest.mark.asyncio
async def test_complete_consumes_dict_stream_without_model_construction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ticks = iter([10.0, 12.0])
    monkeypatch.setattr(llm_client, "time", SimpleNamespace(monotonic=lambda: next(ticks)))
    chunks = [
        {
            "choices": [
                {
                    "delta": {
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": "call-fast",
                                "function": {"name": "Write", "arguments": '{"path":'},
                            }
                        ]
                    },
                    "finish_reason": None,
                }
            ],
            "usage": None,
        },
        {
            "choices": [
                {
                    "delta": {
                        "tool_calls": [
                            {"index": 0, "function": {"arguments": '"demo.py"}'}}
                        ]
                    },
                    "finish_reason": "tool_calls",
                }
            ],
            "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5},
        },
    ]
    parsed_types: list[Any] = []
    fairness_yields: list[float] = []

    async def fake_sleep(delay: float) -> None:
        fairness_yields.append(delay)

    class FakeResponse:
        async def parse(self, *, to: Any) -> FakeStream:
            parsed_types.append(to)
            return FakeStream(chunks)

    class FakeResponseContext:
        async def __aenter__(self) -> FakeResponse:
            return FakeResponse()

        async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
            # Slow cleanup must not enter the shared decode duration.
            monkeypatch.setattr(llm_client, "time", SimpleNamespace(monotonic=lambda: 999.0))

    class FakeStreamingResponse:
        def create(self, **kwargs: Any) -> FakeResponseContext:
            return FakeResponseContext()

    class FakeCompletions:
        with_streaming_response = FakeStreamingResponse()

    class FakeChat:
        completions = FakeCompletions()

    class FakeAsyncOpenAI:
        def __init__(self, **kwargs: Any) -> None:
            self.chat = FakeChat()

    monkeypatch.setattr("blade_agent.host.llm.client.AsyncOpenAI", FakeAsyncOpenAI)
    monkeypatch.setattr("blade_agent.host.llm.client.asyncio.sleep", fake_sleep)
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )

    client = OpenAICompatLLMClient(
        LLMProfile(model="mock", api_base="http://mock/v1", api_key="k")
    )
    result = await client.complete([{"role": "user", "content": "write"}])

    assert parsed_types == [llm_client._DictChatCompletionStream]
    assert fairness_yields == [0, 0]
    assert result["tool_calls"][0]["function"]["arguments"] == '{"path":"demo.py"}'
    assert result["_usage"] == {
        "prompt_tokens": 2,
        "completion_tokens": 3,
        "total_tokens": 5,
    }

    assert result["_stream_duration_ms"] == 2000


@pytest.mark.asyncio
async def test_complete_retries_when_stream_ends_without_finish_reason(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    create_calls: list[dict[str, Any]] = []
    client_headers: list[dict[str, Any]] = []
    observed_deltas: list[Any] = []
    decision_traces: list[dict[str, Any]] = []
    prepare_calls = 0

    original_prepare = llm_client.prepare_messages_for_request

    def record_prepare(*args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        nonlocal prepare_calls
        prepare_calls += 1
        return original_prepare(*args, **kwargs)

    monkeypatch.setattr(llm_client, "prepare_messages_for_request", record_prepare)
    monkeypatch.setattr(
        "blade_agent.host.llm.payload_log.capture_decision_trace",
        decision_traces.append,
    )

    async def fake_sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr("blade_agent.host.llm.client.asyncio.sleep", fake_sleep)
    streams = iter(
        [
            [
                _fake_chunk(content="未完成"),
                _fake_tool_chunk(
                    tool_call_id="partial-call",
                    name="Write",
                    arguments='{"path":',
                ),
            ],
            [
                _fake_chunk(content="已恢复", finish_reason="stop"),
            ],
        ]
    )

    class FakeCompletions:
        async def create(self, **kwargs: Any) -> FakeStream:
            create_calls.append(kwargs)
            return FakeStream(next(streams))

    class FakeChat:
        def __init__(self) -> None:
            self.completions = FakeCompletions()

    class FakeAsyncOpenAI:
        def __init__(self, **kwargs: Any) -> None:
            client_headers.append(kwargs)
            self.chat = FakeChat()

    monkeypatch.setattr(
        "blade_agent.host.llm.client.AsyncOpenAI",
        FakeAsyncOpenAI,
    )
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )

    client = OpenAICompatLLMClient(
        LLMProfile(
            model="minimax/minimax-m2.5",
            api_base="https://api.minimax.chat/v1",
            api_key="k",
        )
    )

    result = await client.complete(
        [
            {
                "role": "user",
                "content": "context",
                "_entry_id": "entry-1",
                "_context": {"kind": "runtime"},
                "_decision_trace": {"assembly": "trace-1"},
            },
            {"role": "user", "content": "hi", "_entry_id": "entry-2"},
        ],
        on_delta=observed_deltas.append,
    )

    assert prepare_calls == 1
    assert len(create_calls) == 2
    assert create_calls[0]["messages"] == create_calls[1]["messages"]
    assert create_calls[0]["messages"] == [{"role": "user", "content": "context\n\nhi"}]
    assert decision_traces[0]["assembly"] == "trace-1"
    assert observed_deltas[1] == {"_stream_reset": True}
    assert result["content"] == "已恢复"
    assert "tool_calls" not in result


@pytest.mark.asyncio
async def test_complete_raises_after_incomplete_stream_retries_are_exhausted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    create_calls: list[dict[str, Any]] = []
    observed_deltas: list[Any] = []

    async def fake_sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr("blade_agent.host.llm.client.asyncio.sleep", fake_sleep)
    _install_fake_openai(
        monkeypatch,
        [_fake_chunk(content="始终未完成")],
        create_calls,
        [],
    )
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )
    client = OpenAICompatLLMClient(
        LLMProfile(model="mock", api_base="http://mock/v1", api_key="k")
    )

    with pytest.raises(llm_client.IncompleteStreamError, match="finish_reason"):
        await client.complete(
            [{"role": "user", "content": "hi"}],
            on_delta=observed_deltas.append,
        )

    assert len(create_calls) == 4
    assert sum(delta == {"_stream_reset": True} for delta in observed_deltas) == 3


@pytest.mark.asyncio
async def test_complete_falls_back_to_non_stream_after_provider_empty_stream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[dict[str, Any]] = []
    deltas: list[Any] = []

    class EmptyProviderStream:
        def __aiter__(self):
            return self

        async def __anext__(self):
            raise APIError(
                "Provider returned an empty response",
                request=httpx.Request(
                    "POST", "https://openrouter.ai/api/v1/chat/completions"
                ),
                body=None,
            )

        async def close(self) -> None:
            return None

    class FakeAsyncOpenAI:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        async def post(self, path: str, **options: Any) -> Any:
            calls.append({"path": path, **options})
            if options.get("stream"):
                return EmptyProviderStream()
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "OK",
                            "reasoning": "brief check",
                        },
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": 2,
                    "completion_tokens": 3,
                    "total_tokens": 5,
                },
            }

    monkeypatch.setattr("blade_agent.host.llm.client.AsyncOpenAI", FakeAsyncOpenAI)
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )

    client = OpenAICompatLLMClient(
        LLMProfile(
            model="anthropic/claude-fable-5",
            api_base="https://openrouter.ai/api/v1",
            api_key="k",
            dialect="openrouter",
            enable_thinking=True,
            reasoning_level="medium",
        )
    )
    result = await client.complete(
        [{"role": "user", "content": "只回复 OK"}],
        on_delta=deltas.append,
    )

    assert result["content"] == "OK"
    assert result["_reasoning"] == "brief check"
    assert result["_finish_reason"] == "stop"
    assert deltas == [{"content": "OK"}]
    assert len(calls) == 2
    assert calls[0]["stream"] is True
    assert calls[1]["body"]["stream"] is False
    assert get_args(calls[1]["cast_to"]) == (str, Any)
    assert "stream_options" not in calls[1]["body"]


def test_non_stream_reasoning_only_response_is_still_empty() -> None:
    result = llm_client._result_from_non_stream_completion(
        {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "reasoning": "hidden thought without a final answer",
                    },
                    "finish_reason": "stop",
                }
            ]
        },
        OpenAICompat(thinking_request_format="openrouter_reasoning"),
    )

    assert result is None


@pytest.mark.asyncio
async def test_complete_converts_image_input_provider_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    model_capabilities.clear_model_capability_overrides()
    _install_fake_async_client(monkeypatch)
    monkeypatch.setattr(
        llm_client,
        "_profile_supports_image_input_async",
        _fake_supports_image_input_async,
    )

    class ImageInputError(Exception):
        status_code = 404

    class FakeCompletions:
        async def create(self, **kwargs: Any) -> FakeStream:
            raise ImageInputError("No endpoints found that support image input")

    class FakeChat:
        def __init__(self) -> None:
            self.completions = FakeCompletions()

    class FakeAsyncOpenAI:
        def __init__(self, **kwargs: Any) -> None:
            self.chat = FakeChat()

    monkeypatch.setattr("blade_agent.host.llm.client.AsyncOpenAI", FakeAsyncOpenAI)

    client = OpenAICompatLLMClient(
        LLMProfile(
            model="openrouter/text-model",
            api_base="https://openrouter.ai/api/v1",
            api_key="k",
        )
    )

    with pytest.raises(ImageInputUnsupported, match="不支持图片输入"):
        await client.complete(
            [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "describe"},
                        {
                            "type": "image_url",
                            "image_url": {"url": "https://example.test/image.png"},
                        },
                    ],
                }
            ]
        )

    assert model_capabilities.is_model_marked_text_only(
        "https://openrouter.ai/api/v1",
        "openrouter/text-model",
    )


def test_engine_config_does_not_inject_helicone_headers_into_profiles() -> None:
    config = EngineConfig(
        model="openai/gpt-5",
        helicone_api_key="sk-helicone",
        fast_model="openai/gpt-5-mini",
    )

    profile = config.create_profile()
    fast_profile = config.fast_profile()

    assert "Helicone-Auth" not in profile.extra_headers
    assert "Helicone-Auth" not in fast_profile.extra_headers
    assert "X-Title" in profile.extra_headers
    assert "X-Title" in fast_profile.extra_headers


def test_fast_profile_with_its_own_key_uses_fixed_key_auth() -> None:
    config = EngineConfig(
        model="gateway/chat",
        model_auth_mode="current_user",
        fast_model="gateway/fast",
        fast_api_key="fast-service-key",
    )

    profile = config.fast_profile()

    assert profile.api_key == "fast-service-key"
    assert profile.model_auth_mode == "fixed_key"


def test_fast_profile_does_not_force_unsupported_thinking_off() -> None:
    config = EngineConfig(
        model="gpt-6-astra",
        fast_model="gpt-6-astra",
        enable_thinking=True,
        thinking_request_format="openai_reasoning_effort",
    )
    profile = config.fast_profile()

    assert profile.enable_thinking is True
    compat = resolve_compat(
        profile.model,
        profile.api_base,
        profile.backend,
        thinking_request_format=profile.thinking_request_format,
    )
    kwargs, _ = _build_request_kwargs(profile, [{"role": "user", "content": "hi"}], None, compat)
    assert kwargs.get("reasoning_effort") != "none"


def test_fast_profile_does_not_inherit_another_models_thinking_format() -> None:
    config = EngineConfig(
        model="gpt-6-astra",
        fast_model="qwen3-fast",
        thinking_request_format="openai_reasoning_effort",
    )

    profile = config.fast_profile()

    assert profile.enable_thinking is True
    assert profile.thinking_request_format == "auto"


def test_app_identity_headers_are_ascii_safe(monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.host.llm import app_identity

    monkeypatch.delenv("BLADE_AGENT_VERSION", raising=False)
    monkeypatch.setattr(app_identity.getpass, "getuser", lambda: "刘金山")
    monkeypatch.setattr(app_identity.socket, "gethostname", lambda: "DESKTOP")

    headers = app_identity.build_app_identity_headers()

    headers["X-Title"].encode("ascii")
    assert headers["X-Title"] == "Blade Agent dev (@DESKTOP)"
    assert headers["HTTP-Referer"] == "https://desktop.bladeai.com"


def test_app_identity_referer_uses_version_when_set(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.host.llm import app_identity

    monkeypatch.setenv("BLADE_AGENT_VERSION", "1.2.3")

    headers = app_identity.build_app_identity_headers()

    assert headers["HTTP-Referer"] == "https://1-2-3.bladeai.com"


def test_engine_config_reads_agent_max_turns(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AGENT_MAX_TURNS", "42")

    config = EngineConfig(model="openai/gpt-5")

    assert config.max_turns == 42


def test_llm_request_timeout_is_independent_config(monkeypatch) -> None:
    monkeypatch.setenv("LLM_REQUEST_TIMEOUT_SECONDS", "42")

    profile = EngineConfig(model="test-model").create_profile()

    assert profile.request_timeout_seconds == 42
