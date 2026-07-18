from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest

from blade_agent.core.protocols.tracing import CompositeTracingProvider
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.tracing import TracingLLMClient


class _RecordingTracingProvider:
    def __init__(self, *, extra_headers: dict[str, str] | None = None) -> None:
        self.extra_headers = dict(extra_headers or {})
        self.requests: list[dict[str, Any]] = []
        self.responses: list[dict[str, Any]] = []
        self.errors: list[dict[str, Any]] = []
        self.flush_calls = 0

    def on_chat_start(self, **_: Any) -> None:
        return None

    def on_chat_end(self, **_: Any) -> None:
        return None

    def on_llm_request(self, **kwargs: Any) -> None:
        self.requests.append(kwargs)

    def on_llm_response(self, **kwargs: Any) -> None:
        self.responses.append(kwargs)

    def on_llm_error(self, **kwargs: Any) -> None:
        self.errors.append(kwargs)

    def on_tool_start(self, **_: Any) -> None:
        return None

    def on_tool_end(self, **_: Any) -> None:
        return None

    def get_extra_headers(self, **_: Any) -> dict[str, str]:
        return dict(self.extra_headers)

    def flush(self) -> None:
        self.flush_calls += 1


class _BrokenTracingProvider(_RecordingTracingProvider):
    def on_llm_request(self, **kwargs: Any) -> None:
        raise RuntimeError("request failed")

    def on_llm_response(self, **kwargs: Any) -> None:
        raise RuntimeError("response failed")

    def on_llm_error(self, **kwargs: Any) -> None:
        raise RuntimeError("error failed")

    def get_extra_headers(self, **_: Any) -> dict[str, str]:
        raise RuntimeError("headers failed")

    def flush(self) -> None:
        raise RuntimeError("flush failed")


class _FakeLLM:
    def __init__(
        self,
        *,
        response: dict[str, Any] | None = None,
        error: Exception | None = None,
    ) -> None:
        self.response = response or {"role": "assistant", "content": "ok"}
        self.error = error
        self.complete_calls: list[dict[str, Any]] = []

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
        del on_delta, on_reasoning_delta, on_tool_call_created
        self.complete_calls.append(
            {
                "messages": messages,
                "tools": tools,
                "config": config,
            }
        )
        if self.error is not None:
            raise self.error
        return self.response

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        del config
        return list(messages)

    @property
    def default_model(self) -> str:
        return "fake-model"


def test_composite_tracing_provider_merges_headers_and_skips_failures() -> None:
    ok_provider = _RecordingTracingProvider(extra_headers={"X-A": "1"})
    broken_provider = _BrokenTracingProvider(extra_headers={"X-B": "2"})
    composite = CompositeTracingProvider([ok_provider, broken_provider])

    headers = composite.get_extra_headers(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
    )
    composite.on_llm_request(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="fake-model",
    )
    composite.flush()

    assert headers == {"X-A": "1"}
    assert ok_provider.requests[0]["session_id"] == "session-1"
    assert ok_provider.flush_calls == 1


@pytest.mark.asyncio
async def test_tracing_llm_client_injects_headers_and_callbacks() -> None:
    provider = _RecordingTracingProvider(extra_headers={"Helicone-Auth": "Bearer key"})
    inner = _FakeLLM()
    client = TracingLLMClient(inner, provider)

    response = await client.complete(
        [{"role": "user", "content": "hello"}],
        tools=[{"type": "function", "function": {"name": "Echo"}}],
        config=LLMRequestConfig(
            model="override-model",
            extra_headers={
                "X-Base": "1",
                "X-Session-ID": "stale-session",
                "X-Trace-Session-Id": "session-1",
                "X-Trace-Chat-Run-Id": "chat-1",
                "X-Trace-Loop-Name": "worker-1",
            },
        ),
    )

    assert response == {"role": "assistant", "content": "ok"}
    assert inner.complete_calls[0]["config"] == LLMRequestConfig(
        model="override-model",
        extra_headers={
            "X-Base": "1",
            "Helicone-Auth": "Bearer key",
            "X-Session-ID": "session-1",
        },
    )
    assert provider.requests[0]["session_id"] == "session-1"
    assert provider.requests[0]["chat_run_id"] == "chat-1"
    assert provider.requests[0]["loop_name"] == "worker-1"
    assert provider.requests[0]["model"] == "override-model"
    assert provider.responses[0]["response"] == {"role": "assistant", "content": "ok"}
    assert provider.responses[0]["duration_ms"] >= 0


@pytest.mark.asyncio
async def test_tracing_llm_client_refreshes_session_header_when_preserving_trace_headers() -> None:
    provider = _RecordingTracingProvider()
    inner = _FakeLLM()
    inner._preserve_trace_headers = True
    client = TracingLLMClient(inner, provider)

    await client.complete(
        [{"role": "user", "content": "hello"}],
        config=LLMRequestConfig(
            extra_headers={
                "X-Session-ID": "stale-session",
                "X-Trace-Session-Id": "session-1",
                "X-Trace-Chat-Run-Id": "chat-1",
                "X-Trace-Loop-Name": "root",
            }
        ),
    )

    headers = inner.complete_calls[0]["config"].extra_headers
    assert headers["X-Session-ID"] == "session-1"
    assert headers["X-Trace-Session-Id"] == "session-1"


@pytest.mark.asyncio
async def test_tracing_llm_client_reports_errors_and_remains_fail_open() -> None:
    provider = _RecordingTracingProvider()
    inner = _FakeLLM(error=RuntimeError("boom"))
    client = TracingLLMClient(inner, provider)

    with pytest.raises(RuntimeError, match="boom"):
        await client.complete(
            [{"role": "user", "content": "hello"}],
            config=LLMRequestConfig(
                extra_headers={
                    "X-Base": "1",
                    "X-Trace-Session-Id": "session-1",
                    "X-Trace-Chat-Run-Id": "chat-1",
                    "X-Trace-Loop-Name": "root",
                }
            ),
        )

    assert inner.complete_calls[0]["config"] == LLMRequestConfig(
        extra_headers={"X-Base": "1", "X-Session-ID": "session-1"}
    )
    assert provider.errors[0]["session_id"] == "session-1"
    assert str(provider.errors[0]["error"]) == "boom"
    assert provider.errors[0]["duration_ms"] >= 0


@pytest.mark.asyncio
async def test_tracing_llm_client_ignores_provider_failures() -> None:
    inner = _FakeLLM()
    client = TracingLLMClient(inner, _BrokenTracingProvider())

    response = await client.complete(
        [{"role": "user", "content": "hello"}],
        config=LLMRequestConfig(
            extra_headers={
                "X-Base": "1",
                "X-Trace-Session-Id": "session-1",
                "X-Trace-Chat-Run-Id": "chat-1",
                "X-Trace-Loop-Name": "root",
            }
        ),
    )

    assert response == {"role": "assistant", "content": "ok"}
    assert inner.complete_calls[0]["config"] == LLMRequestConfig(
        extra_headers={"X-Base": "1", "X-Session-ID": "session-1"}
    )


@pytest.mark.asyncio
async def test_tracing_llm_client_drops_provider_trace_headers_from_outbound_request() -> None:
    provider = _RecordingTracingProvider(
        extra_headers={
            "Helicone-Auth": "Bearer key",
            "X-Trace-Leaked": "should-not-leak",
        }
    )
    inner = _FakeLLM()
    client = TracingLLMClient(inner, provider)

    await client.complete(
        [{"role": "user", "content": "hello"}],
        config=LLMRequestConfig(
            extra_headers={
                "X-Base": "1",
                "X-Trace-Session-Id": "session-1",
                "X-Trace-Chat-Run-Id": "chat-1",
                "X-Trace-Loop-Name": "root",
            }
        ),
    )

    assert inner.complete_calls[0]["config"] == LLMRequestConfig(
        extra_headers={
            "X-Base": "1",
            "Helicone-Auth": "Bearer key",
            "X-Session-ID": "session-1",
        }
    )
