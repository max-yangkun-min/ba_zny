from __future__ import annotations

import sys
from types import ModuleType
from typing import Any

from blade_agent.core.protocols.tracing import CompositeTracingProvider
from blade_agent.host.tracing import create_tracing_provider
from blade_agent.host.tracing.helicone import HeliconeTracingProvider
from blade_agent.host.tracing.langfuse import LangfuseTracingProvider


class _FakeGeneration:
    def __init__(self) -> None:
        self.update_calls: list[dict[str, Any]] = []
        self.end_calls = 0

    def update(self, **kwargs: Any) -> None:
        self.update_calls.append(kwargs)

    def end(self) -> None:
        self.end_calls += 1


class _FakeSpan:
    def __init__(self) -> None:
        self.update_calls: list[dict[str, Any]] = []
        self.end_calls = 0
        self.spans: list[_FakeSpan] = []
        self.generations: list[_FakeGeneration] = []

    def update(self, **kwargs: Any) -> None:
        self.update_calls.append(kwargs)

    def end(self) -> None:
        self.end_calls += 1

    def start_span(self, **kwargs: Any) -> _FakeSpan:
        span = _FakeSpan()
        span.kwargs = kwargs  # type: ignore[attr-defined]
        self.spans.append(span)
        return span

    def start_observation(self, **kwargs: Any) -> _FakeSpan | _FakeGeneration:
        if kwargs.get("as_type") == "generation":
            return self.start_generation(**kwargs)
        return self.start_span(**kwargs)

    def start_generation(self, **kwargs: Any) -> _FakeGeneration:
        generation = _FakeGeneration()
        generation.kwargs = kwargs  # type: ignore[attr-defined]
        self.generations.append(generation)
        return generation


class _FakeRootSpan(_FakeSpan):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__()
        self.init_kwargs = kwargs
        self.trace_updates: list[dict[str, Any]] = []

    def update_trace(self, **kwargs: Any) -> None:
        self.trace_updates.append(kwargs)


class _FakeLangfuseClient:
    last_instance: _FakeLangfuseClient | None = None

    def __init__(self, **kwargs: Any) -> None:
        self.init_kwargs = kwargs
        self.start_span_calls: list[_FakeRootSpan] = []
        self.flush_calls = 0
        self.create_trace_id_calls: list[str | None] = []
        _FakeLangfuseClient.last_instance = self

    def create_trace_id(self, *, seed: str | None = None) -> str:
        self.create_trace_id_calls.append(seed)
        return f"trace-{seed or 'random'}"

    def start_span(self, **kwargs: Any) -> _FakeRootSpan:
        span = _FakeRootSpan(**kwargs)
        self.start_span_calls.append(span)
        return span

    def start_observation(self, **kwargs: Any) -> _FakeRootSpan:
        return self.start_span(**kwargs)

    def flush(self) -> None:
        self.flush_calls += 1


def _install_fake_langfuse(monkeypatch: Any) -> None:
    module = ModuleType("langfuse")
    module.Langfuse = _FakeLangfuseClient
    monkeypatch.setitem(sys.modules, "langfuse", module)


def test_create_tracing_provider_returns_none_when_env_empty(monkeypatch: Any) -> None:
    monkeypatch.delenv("HELICONE_API_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_HOST", raising=False)
    monkeypatch.delenv("TRACING_BACKENDS", raising=False)

    assert create_tracing_provider() is None


def test_create_tracing_provider_builds_helicone_provider(monkeypatch: Any) -> None:
    monkeypatch.setenv("HELICONE_API_KEY", "sk-helicone")
    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_HOST", raising=False)
    monkeypatch.delenv("TRACING_BACKENDS", raising=False)

    provider = create_tracing_provider()

    assert isinstance(provider, HeliconeTracingProvider)
    assert provider.get_extra_headers(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
    ) == {
        "Helicone-Auth": "Bearer sk-helicone",
        "Helicone-Session-Id": "chat-1",
        "Helicone-Session-Name": "session-1",
    }


def test_create_tracing_provider_builds_composite_provider(monkeypatch: Any) -> None:
    _install_fake_langfuse(monkeypatch)
    monkeypatch.setenv("HELICONE_API_KEY", "sk-helicone")
    monkeypatch.setenv("LANGFUSE_PUBLIC_KEY", "pk-lf")
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "sk-lf")
    monkeypatch.setenv("LANGFUSE_HOST", "http://langfuse.local")
    monkeypatch.delenv("TRACING_BACKENDS", raising=False)

    provider = create_tracing_provider()

    assert isinstance(provider, CompositeTracingProvider)
    assert [type(item).__name__ for item in provider._providers] == [
        "HeliconeTracingProvider",
        "LangfuseTracingProvider",
    ]


def test_create_tracing_provider_respects_backend_allowlist(monkeypatch: Any) -> None:
    _install_fake_langfuse(monkeypatch)
    monkeypatch.setenv("HELICONE_API_KEY", "sk-helicone")
    monkeypatch.setenv("LANGFUSE_PUBLIC_KEY", "pk-lf")
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "sk-lf")
    monkeypatch.setenv("TRACING_BACKENDS", "helicone")

    provider = create_tracing_provider()

    assert isinstance(provider, HeliconeTracingProvider)


def test_langfuse_tracing_provider_records_lifecycle(monkeypatch: Any) -> None:
    _install_fake_langfuse(monkeypatch)

    provider = LangfuseTracingProvider(
        public_key="pk-lf",
        secret_key="sk-lf",
        host="http://langfuse.local",
    )
    client = _FakeLangfuseClient.last_instance
    assert client is not None

    provider.on_chat_start(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        metadata={"mode": "executing"},
    )
    provider.on_llm_request(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        messages=[{"role": "user", "content": "hello"}],
        tools=None,
        model="gpt-test",
    )
    provider.on_llm_response(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        response={"content": "ok", "_usage": {"total_tokens": 3}},
        duration_ms=12.5,
    )
    provider.on_tool_start(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        tool_name="Search",
        arguments={"q": "hello"},
    )
    provider.on_tool_end(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        tool_name="Search",
        result="done",
        is_error=False,
        duration_ms=8.1,
    )
    provider.on_chat_end(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        metadata={"status": "completed"},
    )
    provider.flush()

    root_span = client.start_span_calls[0]
    turn_span = root_span.spans[0]
    assert client.init_kwargs == {
        "public_key": "pk-lf",
        "secret_key": "sk-lf",
        "host": "http://langfuse.local",
    }
    assert client.create_trace_id_calls == ["chat-1"]
    assert root_span.init_kwargs == {
        "trace_context": {"trace_id": "trace-chat-1"},
        "name": "chat",
        "input": {"session_id": "session-1", "chat_run_id": "chat-1"},
        "metadata": {"mode": "executing"},
        "as_type": "span",
    }
    assert root_span.trace_updates == [
        {
            "name": "chat",
            "session_id": "session-1",
            "metadata": {"mode": "executing"},
        },
        {
            "name": "chat",
            "session_id": "session-1",
            "metadata": {"mode": "executing", "status": "completed"},
        },
    ]
    assert turn_span.kwargs == {  # type: ignore[attr-defined]
        "name": "turn:root",
        "metadata": {"loop_name": "root", "turn_index": 1},
        "as_type": "span",
    }
    assert turn_span.generations[0].kwargs == {  # type: ignore[attr-defined]
        "name": "llm:root",
        "model": "gpt-test",
        "input": {
            "messages": [{"role": "user", "content": "hello"}],
            "tools": [],
        },
        "metadata": {"loop_name": "root", "gen_index": 1},
        "as_type": "generation",
    }
    assert turn_span.generations[0].update_calls == [
        {
            "output": {"content": "ok", "_usage": {"total_tokens": 3}},
            "usage_details": {"total_tokens": 3},
            "metadata": {"duration_ms": 12.5, "loop_name": "root"},
        }
    ]
    assert turn_span.generations[0].end_calls == 1
    assert turn_span.spans[0].kwargs == {  # type: ignore[attr-defined]
        "name": "tool:Search",
        "input": {"q": "hello"},
        "metadata": {"loop_name": "root", "tool_name": "Search"},
        "as_type": "span",
    }
    assert turn_span.spans[0].update_calls == [
        {
            "output": "done",
            "level": "DEFAULT",
            "status_message": None,
            "metadata": {
                "duration_ms": 8.1,
                "loop_name": "root",
                "tool_name": "Search",
            },
        }
    ]
    assert turn_span.spans[0].end_calls == 1
    assert turn_span.update_calls == [{"metadata": {"status": "completed"}}]
    assert turn_span.end_calls == 1
    assert root_span.update_calls == [
        {
            "output": {"status": "completed"},
            "metadata": {"mode": "executing", "status": "completed"},
        }
    ]
    assert root_span.end_calls == 1
    assert client.flush_calls == 1
