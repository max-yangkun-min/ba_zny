from __future__ import annotations

from typing import Any

import pytest

from blade_agent.host.llm import ContextLengthExceeded, LLMProfile, OpenAICompatLLMClient


pytestmark = pytest.mark.usefixtures("offline_model_metadata")


class _FakeOpenAIError(Exception):
    def __init__(self, message: str, *, status_code: int, body: dict[str, Any]) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.body = body


def _install_fake_async_client(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeAsyncClient:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

        async def __aenter__(self) -> FakeAsyncClient:
            return self

        async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
            return None

    monkeypatch.setattr("blade_agent.host.llm.client.httpx.AsyncClient", FakeAsyncClient)


def _install_raising_openai(
    monkeypatch: pytest.MonkeyPatch,
    exc: Exception,
) -> None:
    class FakeCompletions:
        async def create(self, **kwargs: Any) -> Any:
            raise exc

    class FakeChat:
        def __init__(self) -> None:
            self.completions = FakeCompletions()

    class FakeAsyncOpenAI:
        def __init__(self, **kwargs: Any) -> None:
            self.chat = FakeChat()

    monkeypatch.setattr("blade_agent.host.llm.client.AsyncOpenAI", FakeAsyncOpenAI)


def _make_client() -> OpenAICompatLLMClient:
    return OpenAICompatLLMClient(
        LLMProfile(
            model="openai/gpt-5",
            api_base="https://api.example.com/v1",
            api_key="test-key",
        )
    )


@pytest.mark.asyncio
async def test_complete_raises_context_length_exceeded_for_error_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_fake_async_client(monkeypatch)
    _install_raising_openai(
        monkeypatch,
        _FakeOpenAIError(
            "overflow",
            status_code=400,
            body={
                "error": {
                    "type": "invalid_request_error",
                    "code": "context_length_exceeded",
                    "message": "context length exceeded",
                }
            },
        ),
    )

    client = _make_client()

    with pytest.raises(ContextLengthExceeded):
        await client.complete([{"role": "user", "content": "hello"}])


@pytest.mark.asyncio
@pytest.mark.parametrize("message", [
    "This model's maximum context length is 128000 tokens, but your request is too long.",
    "Input exceeds the context limit (1048568 tokens). Please shorten the input.",
], ids=["context-length", "context-limit"])
async def test_complete_raises_context_length_exceeded_for_message_keywords(
    monkeypatch: pytest.MonkeyPatch, message: str,
) -> None:
    _install_fake_async_client(monkeypatch)
    _install_raising_openai(
        monkeypatch,
        _FakeOpenAIError(
            "maximum context length",
            status_code=400,
            body={
                "error": {
                    "type": "bad_request",
                    "message": message,
                }
            },
        ),
    )

    client = _make_client()

    with pytest.raises(ContextLengthExceeded):
        await client.complete([{"role": "user", "content": "hello"}])


@pytest.mark.asyncio
async def test_complete_surfaces_safe_bad_request_summary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    exc = _FakeOpenAIError(
        "plain bad request",
        status_code=400,
        body={"error": {"type": "invalid_request_error", "message": "bad request"}},
    )
    _install_fake_async_client(monkeypatch)
    _install_raising_openai(monkeypatch, exc)

    client = _make_client()

    from blade_agent.host.llm.errors import ProviderLLMError

    with pytest.raises(ProviderLLMError) as raised:
        await client.complete([{"role": "user", "content": "hello"}])

    assert raised.value.__cause__ is exc
    assert raised.value.user_message == "模型服务返回错误（HTTP 400）：bad request"


@pytest.mark.asyncio
async def test_complete_keeps_non_400_errors_on_original_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    exc = _FakeOpenAIError(
        "server exploded",
        status_code=500,
        body={
            "error": {
                "type": "server_error",
                "code": "context_length_exceeded",
                "message": "maximum context length exceeded",
            }
        },
    )
    _install_fake_async_client(monkeypatch)
    _install_raising_openai(monkeypatch, exc)

    client = _make_client()
    monkeypatch.setattr(client, "_RESPONSE_MAX_RETRIES", 0)

    from blade_agent.host.llm.errors import ProviderLLMError

    with pytest.raises(ProviderLLMError) as raised:
        await client.complete([{"role": "user", "content": "hello"}])

    assert raised.value.category == "upstream_unavailable"
    assert raised.value.status_code == 500
    assert raised.value.__cause__ is exc
