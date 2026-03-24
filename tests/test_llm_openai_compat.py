"""Tests for the OpenAI-compatible LLM adapter."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.config import LLMProfile
from blade_agent.core.llm import (
    _build_request_kwargs,
    _prepare_messages_for_request,
    chat_completion,
)
from blade_agent.core.openai_compat import OpenAICompat, resolve_compat
from blade_agent.core.tool_loader import ToolDef


class FakeDump:
    def __init__(self, **kwargs: Any) -> None:
        for key, value in kwargs.items():
            setattr(self, key, value)

    def model_dump(self, exclude_none: bool = False) -> dict[str, Any]:
        data = dict(self.__dict__)
        if exclude_none:
            data = {k: v for k, v in data.items() if v is not None}
        return data


class FakeFunction(FakeDump):
    pass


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
    reasoning_content: str | None = None,
    reasoning_details: list[dict[str, Any]] | None = None,
    tool_calls: list[FakeToolCallDelta] | None = None,
    finish_reason: str | None = None,
    usage: FakeUsage | None = None,
) -> Any:
    delta = FakeDelta(
        content=content,
        tool_calls=tool_calls,
        reasoning_content=reasoning_content,
        model_extra={
            **({"reasoning": reasoning} if reasoning is not None else {}),
            **({"reasoning_details": reasoning_details} if reasoning_details else {}),
        },
    )
    return SimpleNamespace(
        choices=[FakeChoice(delta=delta, finish_reason=finish_reason)],
        usage=usage,
    )


def _install_fake_openai(
    monkeypatch: pytest.MonkeyPatch, chunks: list[Any], calls: list[dict[str, Any]]
) -> None:
    class FakeCompletions:
        async def create(self, **kwargs: Any) -> FakeStream:
            calls.append(kwargs)
            return FakeStream(chunks)

    class FakeChat:
        def __init__(self) -> None:
            self.completions = FakeCompletions()

    class FakeAsyncOpenAI:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs
            self.chat = FakeChat()

    monkeypatch.setattr("blade_agent.core.llm.AsyncOpenAI", FakeAsyncOpenAI)


def _install_fake_async_client(
    monkeypatch: pytest.MonkeyPatch,
    init_calls: list[dict[str, Any]],
    lifecycle: list[str],
) -> None:
    class FakeAsyncClient:
        def __init__(self, **kwargs: Any) -> None:
            init_calls.append(kwargs)

        async def __aenter__(self) -> FakeAsyncClient:
            lifecycle.append("enter")
            return self

        async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
            lifecycle.append("exit")

    monkeypatch.setattr("blade_agent.core.llm.httpx.AsyncClient", FakeAsyncClient)


def test_resolve_compat_for_supported_families():
    minimax = resolve_compat("minimax/minimax-m2.5", "https://openrouter.ai/api/v1")
    assert minimax.thinking_request_format == "openrouter_reasoning"
    assert minimax.requires_reasoning_replay is True

    glm = resolve_compat("z-ai/glm-4.6v", "https://api.z.ai/api/coding/paas/v4")
    assert glm.thinking_request_format == "zai_thinking"
    assert glm.supports_image_input is True

    qwen = resolve_compat("qwen/qwen3-vl-8b-thinking", "https://openrouter.ai/api/v1")
    assert qwen.thinking_request_format == "qwen_enable_thinking"
    assert qwen.supports_image_input is True

    qwen35 = resolve_compat("qwen/qwen3.5-397b-a17b", "https://openrouter.ai/api/v1")
    assert qwen35.thinking_request_format == "qwen_enable_thinking"
    assert qwen35.supports_image_input is True


def test_prepare_messages_for_request_replays_reasoning_and_strips_internal_fields():
    compat = OpenAICompat(requires_reasoning_replay=True, replay_reasoning_mode="keep")
    messages = [
        {
            "role": "assistant",
            "content": "final answer",
            "_reasoning": "hidden thought",
            "_reasoning_details": [
                {"type": "reasoning.text", "text": "hidden thought"}
            ],
            "_usage": {"total_tokens": 1},
            "_blocks": [{"type": "thinking", "thinking": "hidden thought"}],
        }
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert prepared[0]["reasoning"] == "hidden thought"
    assert prepared[0]["reasoning_details"] == [
        {"type": "reasoning.text", "text": "hidden thought"}
    ]
    assert "_reasoning" not in prepared[0]
    assert "_reasoning_details" not in prepared[0]
    assert "_blocks" not in prepared[0]


def test_prepare_messages_for_request_strips_images_for_non_vision_models():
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

    assert prepared[0]["content"] == [{"type": "text", "text": "describe"}]


def test_prepare_messages_for_request_textifies_reasoning_when_requested():
    compat = OpenAICompat(
        requires_reasoning_replay=True, replay_reasoning_mode="textify"
    )
    messages = [
        {
            "role": "assistant",
            "content": "final answer",
            "_reasoning": "hidden thought",
        }
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert prepared[0]["content"].startswith("<thinking>\nhidden thought\n</thinking>")
    assert "final answer" in prepared[0]["content"]


def test_prepare_messages_for_request_drops_reasoning_when_requested():
    compat = OpenAICompat(requires_reasoning_replay=True, replay_reasoning_mode="drop")
    messages = [
        {
            "role": "assistant",
            "content": "final answer",
            "_reasoning": "hidden thought",
            "_reasoning_details": [
                {"type": "reasoning.text", "text": "hidden thought"}
            ],
        }
    ]

    prepared = _prepare_messages_for_request(messages, compat)

    assert "reasoning" not in prepared[0]
    assert "reasoning_details" not in prepared[0]


def test_build_request_kwargs_maps_thinking_formats():
    tool = ToolDef(
        name="demo", description="demo", parameters={"type": "object", "properties": {}}
    )

    profile = LLMProfile(
        model="minimax/minimax-m2.5", api_base="https://openrouter.ai/api/v1"
    )
    kwargs, request_options = _build_request_kwargs(
        profile,
        [{"role": "user", "content": "hi"}],
        [tool],
        resolve_compat(profile.model, profile.api_base),
    )
    assert request_options["extra_body"] == {"reasoning": {"enabled": True}}
    assert kwargs["stream_options"] == {"include_usage": True}
    assert kwargs["tools"][0]["function"]["name"] == "demo"

    glm_profile = LLMProfile(
        model="z-ai/glm-4.6", api_base="https://api.z.ai/api/coding/paas/v4"
    )
    _, glm_request_options = _build_request_kwargs(
        glm_profile,
        [{"role": "user", "content": "hi"}],
        None,
        resolve_compat(glm_profile.model, glm_profile.api_base),
    )
    assert glm_request_options["extra_body"] == {"thinking": {"type": "enabled"}}

    qwen_profile = LLMProfile(
        model="qwen/qwen3-vl-8b-thinking",
        api_base="https://openrouter.ai/api/v1",
    )
    _, qwen_request_options = _build_request_kwargs(
        qwen_profile,
        [{"role": "user", "content": "hi"}],
        None,
        resolve_compat(qwen_profile.model, qwen_profile.api_base),
    )
    assert qwen_request_options["extra_body"] == {"enable_thinking": True}


@pytest.mark.asyncio
async def test_chat_completion_streams_reasoning_and_tool_calls(
    monkeypatch: pytest.MonkeyPatch,
):
    calls: list[dict[str, Any]] = []
    async_client_calls: list[dict[str, Any]] = []
    lifecycle: list[str] = []
    chunks = [
        _fake_chunk(
            reasoning="step ",
            reasoning_details=[{"type": "reasoning.text", "text": "step "}],
        ),
        _fake_chunk(
            tool_calls=[
                FakeToolCallDelta(
                    index=0,
                    id="call-1",
                    function=FakeFunction(name="search", arguments="{"),
                )
            ]
        ),
        _fake_chunk(
            tool_calls=[
                FakeToolCallDelta(
                    index=0,
                    id=None,
                    function=FakeFunction(name=None, arguments='"q":"blade"}'),
                )
            ]
        ),
        _fake_chunk(content="answer"),
        SimpleNamespace(choices=[], usage=FakeUsage(total_tokens=42)),
    ]
    _install_fake_openai(monkeypatch, chunks, calls)
    _install_fake_async_client(monkeypatch, async_client_calls, lifecycle)
    monkeypatch.setenv("SSL_VERIFY", "true")

    reasoning_deltas: list[str] = []
    tool_created: list[str] = []
    text_deltas: list[str] = []

    profile = LLMProfile(
        model="minimax/minimax-m2.5", api_base="https://openrouter.ai/api/v1"
    )
    result = await chat_completion(
        profile,
        [{"role": "user", "content": "hi"}],
        on_delta=lambda delta: text_deltas.append(delta.content),
        on_reasoning_delta=reasoning_deltas.append,
        on_tool_call_created=lambda tc: tool_created.append(tc.function.name),
    )

    assert calls[0]["extra_body"] == {"reasoning": {"enabled": True}}
    assert async_client_calls == [{"verify": True}]
    assert lifecycle == ["enter", "exit"]
    assert reasoning_deltas == ["step "]
    assert text_deltas == ["answer"]
    assert tool_created == ["search"]
    assert result["content"] == "answer"
    assert result["_reasoning"] == "step "
    assert result["_reasoning_details"] == [{"type": "reasoning.text", "text": "step "}]
    assert result["tool_calls"][0]["function"]["name"] == "search"
    assert result["tool_calls"][0]["function"]["arguments"] == '{"q":"blade"}'
    assert result["_usage"]["total_tokens"] == 42
    assert result["_blocks"][0]["type"] == "thinking"


@pytest.mark.asyncio
async def test_chat_completion_disables_ssl_verification_when_requested(
    monkeypatch: pytest.MonkeyPatch,
):
    calls: list[dict[str, Any]] = []
    async_client_calls: list[dict[str, Any]] = []
    lifecycle: list[str] = []
    _install_fake_openai(monkeypatch, [_fake_chunk(content="ok")], calls)
    _install_fake_async_client(monkeypatch, async_client_calls, lifecycle)
    monkeypatch.setenv("SSL_VERIFY", "false")

    profile = LLMProfile(
        model="minimax/minimax-m2.5", api_base="https://openrouter.ai/api/v1"
    )
    await chat_completion(profile, [{"role": "user", "content": "hi"}])

    assert async_client_calls == [{"verify": False}]
    assert lifecycle == ["enter", "exit"]


@pytest.mark.asyncio
async def test_chat_completion_preserves_multimodal_messages_for_vision_models(
    monkeypatch: pytest.MonkeyPatch,
):
    calls: list[dict[str, Any]] = []
    chunks = [_fake_chunk(content="vision ok")]
    _install_fake_openai(monkeypatch, chunks, calls)

    profile = LLMProfile(
        model="qwen/qwen3-vl-8b-thinking",
        api_base="https://openrouter.ai/api/v1",
    )
    await chat_completion(
        profile,
        [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "describe"},
                    {
                        "type": "image_url",
                        "image_url": {"url": "data:image/png;base64,abc"},
                    },
                ],
            }
        ],
    )

    sent_message = calls[0]["messages"][0]
    assert isinstance(sent_message["content"], list)
    assert sent_message["content"][1]["type"] == "image_url"
    assert calls[0]["extra_body"] == {"enable_thinking": True}


@pytest.mark.asyncio
async def test_chat_completion_preserves_multimodal_messages_for_qwen35(
    monkeypatch: pytest.MonkeyPatch,
):
    calls: list[dict[str, Any]] = []
    chunks = [_fake_chunk(content="vision ok")]
    _install_fake_openai(monkeypatch, chunks, calls)

    profile = LLMProfile(
        model="qwen/qwen3.5-397b-a17b",
        api_base="https://openrouter.ai/api/v1",
    )
    await chat_completion(
        profile,
        [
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
        ],
    )

    sent_message = calls[0]["messages"][0]
    assert isinstance(sent_message["content"], list)
    assert sent_message["content"][1]["type"] == "image_url"
    assert calls[0]["extra_body"] == {"enable_thinking": True}
