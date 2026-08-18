from __future__ import annotations

import sys
import json
from types import ModuleType
from typing import Any

from blade_agent.core.protocols.tracing import CompositeTracingProvider
from blade_agent.host.tracing import create_tracing_provider
from blade_agent.host.tracing.diagnostic_jsonl import DiagnosticJsonlTracingProvider
from blade_agent.host.tracing.helicone import HeliconeTracingProvider
from blade_agent.host.tracing.langfuse import LangfuseTracingProvider
from blade_agent.host.tracing.opentelemetry import OpenTelemetryTracingProvider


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
        self.end_kwargs: list[dict[str, Any]] = []
        self.attributes: dict[str, Any] = {}
        self.spans: list[_FakeSpan] = []
        self.generations: list[_FakeGeneration] = []

    def update(self, **kwargs: Any) -> None:
        self.update_calls.append(kwargs)

    def set_attribute(self, key: str, value: Any) -> None:
        self.attributes[key] = value

    def end(self, **kwargs: Any) -> None:
        self.end_calls += 1
        self.end_kwargs.append(kwargs)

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
    monkeypatch.delenv("BLADE_TRACE_JSONL_PATH", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)

    assert create_tracing_provider() is None


def test_create_tracing_provider_builds_helicone_provider(monkeypatch: Any) -> None:
    monkeypatch.setenv("HELICONE_API_KEY", "sk-helicone")
    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_HOST", raising=False)
    monkeypatch.delenv("TRACING_BACKENDS", raising=False)
    monkeypatch.delenv("BLADE_TRACE_JSONL_PATH", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)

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
    monkeypatch.delenv("BLADE_TRACE_JSONL_PATH", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)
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
    monkeypatch.delenv("BLADE_TRACE_JSONL_PATH", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)
    monkeypatch.setenv("TRACING_BACKENDS", "helicone")

    provider = create_tracing_provider()

    assert isinstance(provider, HeliconeTracingProvider)


def test_create_tracing_provider_builds_jsonl_provider(monkeypatch: Any, tmp_path: Any) -> None:
    trace_path = tmp_path / "traces" / "spans.jsonl"
    monkeypatch.delenv("HELICONE_API_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)
    monkeypatch.setenv("BLADE_TRACE_JSONL_PATH", str(trace_path))
    monkeypatch.setenv("TRACING_BACKENDS", "jsonl")

    provider = create_tracing_provider()

    assert isinstance(provider, DiagnosticJsonlTracingProvider)


def test_create_tracing_provider_builds_otel_provider(monkeypatch: Any) -> None:
    monkeypatch.delenv("HELICONE_API_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    monkeypatch.delenv("BLADE_TRACE_JSONL_PATH", raising=False)
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://otel.local:4318")
    monkeypatch.setenv("TRACING_BACKENDS", "otel")

    provider = create_tracing_provider()

    assert isinstance(provider, OpenTelemetryTracingProvider)


def test_diagnostic_jsonl_tracing_provider_writes_lifecycle(tmp_path: Any) -> None:
    trace_path = tmp_path / "spans.jsonl"
    provider = DiagnosticJsonlTracingProvider(trace_path)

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
        tools=[{"name": "Search"}],
        model="model-a",
    )
    provider.on_tool_end(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        tool_name="Search",
        result="done",
        is_error=False,
        duration_ms=5.0,
    )

    records = [json.loads(line) for line in trace_path.read_text(encoding="utf-8").splitlines()]

    assert [record["event"] for record in records] == [
        "chat.start",
        "llm.request",
        "tool.end",
    ]
    assert records[1]["message_count"] == 1
    assert records[1]["messages"] == [
        {"role": "user", "content_len": 5, "has_tool_calls": False}
    ]
    assert records[2]["duration_ms"] == 5.0


def test_opentelemetry_tool_spans_keep_same_tool_calls_separate() -> None:
    provider = OpenTelemetryTracingProvider.__new__(OpenTelemetryTracingProvider)
    provider._tool_spans = {}
    first = _FakeSpan()
    second = _FakeSpan()
    spans = [first, second]

    def start_child(name: str, *, chat_run_id: str, attributes: dict[str, Any]) -> _FakeSpan:
        del name, chat_run_id, attributes
        return spans.pop(0)

    provider._start_child = start_child

    for _ in range(2):
        provider.on_tool_start(
            session_id="session-1",
            chat_run_id="chat-1",
            loop_name="root",
            tool_name="fork:Agent",
            arguments={"prompt": "run"},
            tool_call_id=f"tool-{_}",
        )

    provider.on_tool_end(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        tool_name="fork:Agent",
        result="second",
        is_error=False,
        duration_ms=22.0,
        tool_call_id="tool-1",
    )
    provider.on_tool_end(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        tool_name="fork:Agent",
        result="first",
        is_error=False,
        duration_ms=11.0,
        tool_call_id="tool-0",
    )

    assert first.end_calls == 1
    assert first.attributes["blade.duration_ms"] == 11.0
    assert second.end_calls == 1
    assert second.attributes["blade.duration_ms"] == 22.0
    assert provider._tool_spans == {}


def test_opentelemetry_chat_end_closes_unfinished_tool_span() -> None:
    provider = OpenTelemetryTracingProvider.__new__(OpenTelemetryTracingProvider)
    provider._llm_spans = {}
    provider._tool_spans = {}
    root = _FakeSpan()
    tool = _FakeSpan()
    provider._chat_spans = {"chat-1": root}

    def start_child(name: str, *, chat_run_id: str, attributes: dict[str, Any]) -> _FakeSpan:
        del name, chat_run_id, attributes
        return tool

    provider._start_child = start_child

    provider.on_tool_start(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        tool_name="bash:Bash",
        arguments={"command": "sleep 10"},
        tool_call_id="tool-1",
    )
    provider.on_chat_end(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        metadata={"status": "cancelled", "duration_ms": 12.0},
    )

    assert tool.end_calls == 1
    assert root.end_calls == 1
    assert root.attributes["blade.status"] == "cancelled"
    assert root.attributes["blade.duration_ms"] == 12.0
    assert provider._tool_spans == {}
    assert provider._chat_spans == {}


def test_opentelemetry_pre_chat_stage_spans_use_recorded_duration() -> None:
    class FakeTrace:
        @staticmethod
        def set_span_in_context(span: _FakeSpan) -> _FakeSpan:
            return span

    class FakeTracer:
        def __init__(self) -> None:
            self.spans: list[_FakeSpan] = []

        def start_span(self, name: str, **kwargs: Any) -> _FakeSpan:
            span = _FakeSpan()
            span.name = name  # type: ignore[attr-defined]
            span.start_time = kwargs.get("start_time")  # type: ignore[attr-defined]
            self.spans.append(span)
            return span

    provider = OpenTelemetryTracingProvider.__new__(OpenTelemetryTracingProvider)
    provider._chat_spans = {}
    provider._trace = FakeTrace()
    tracer = FakeTracer()
    provider._tracer = tracer

    provider.on_chat_start(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        metadata={
            "mode": "executing",
            "model": "model-a",
            "build_prompt_ms": 250.0,
            "total_pre_chat_start_ms": 300.0,
        },
    )

    root = next(span for span in tracer.spans if span.name == "chat.run")  # type: ignore[attr-defined]
    build_prompt = next(
        span for span in tracer.spans if span.name == "stage.build_prompt"  # type: ignore[attr-defined]
    )
    total_prestart = next(
        span
        for span in tracer.spans
        if span.name == "stage.total_pre_chat_start"  # type: ignore[attr-defined]
    )

    assert root.start_time is not None  # type: ignore[attr-defined]
    assert build_prompt.start_time is not None  # type: ignore[attr-defined]
    assert build_prompt.end_kwargs[0]["end_time"] is not None
    assert (build_prompt.end_kwargs[0]["end_time"] - build_prompt.start_time) / 1_000_000 == 250.0  # type: ignore[attr-defined]
    assert (
        total_prestart.end_kwargs[0]["end_time"] - total_prestart.start_time  # type: ignore[attr-defined]
    ) / 1_000_000 == 300.0
    assert root.start_time <= total_prestart.start_time  # type: ignore[attr-defined]


def test_opentelemetry_llm_spans_keep_overlapping_requests_separate() -> None:
    provider = OpenTelemetryTracingProvider.__new__(OpenTelemetryTracingProvider)
    provider._llm_spans = {}
    first = _FakeSpan()
    second = _FakeSpan()
    spans = [first, second]

    def start_child(name: str, *, chat_run_id: str, attributes: dict[str, Any]) -> _FakeSpan:
        del name, chat_run_id, attributes
        return spans.pop(0)

    provider._start_child = start_child

    for request_id in ("llm-1", "llm-2"):
        provider.on_llm_request(
            session_id="session-1",
            chat_run_id="chat-1",
            loop_name="root",
            messages=[{"role": "user", "content": "hello"}],
            tools=[],
            model="model-a",
            llm_request_id=request_id,
        )

    provider.on_llm_response(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        response={"content": "second"},
        duration_ms=22.0,
        llm_request_id="llm-2",
    )
    provider.on_llm_response(
        session_id="session-1",
        chat_run_id="chat-1",
        loop_name="root",
        response={"content": "first"},
        duration_ms=11.0,
        llm_request_id="llm-1",
    )

    assert first.end_calls == 1
    assert first.attributes["blade.duration_ms"] == 11.0
    assert second.end_calls == 1
    assert second.attributes["blade.duration_ms"] == 22.0
    assert provider._llm_spans == {}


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
        "metadata": {"loop_name": "root", "tool_call_id": "", "tool_name": "Search"},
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
                "tool_call_id": "",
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


def test_langfuse_tracing_provider_cleans_up_standalone_llm_calls(monkeypatch: Any) -> None:
    """没有走 on_chat_start/on_chat_end 的独立 LLM 调用（比如早期标题生成，
    每次用一个全新的合成 chat_run_id、只调一次 LLM 就结束）必须在
    on_llm_response 里自己清理，否则 _trace_ids/_turn_counts/_gen_counters
    会随着每次这样的调用无限增长（见 PR #1773 review 意见）。"""
    _install_fake_langfuse(monkeypatch)

    provider = LangfuseTracingProvider(
        public_key="pk-lf",
        secret_key="sk-lf",
        host="http://langfuse.local",
    )

    provider.on_llm_request(
        session_id="session-1",
        chat_run_id="early-title-abc",
        loop_name="root",
        messages=[{"role": "user", "content": "帮我写一份季度报告"}],
        tools=None,
        model="gpt-test",
    )
    provider.on_llm_response(
        session_id="session-1",
        chat_run_id="early-title-abc",
        loop_name="root",
        response={"content": "ok"},
        duration_ms=5.0,
    )

    assert "early-title-abc" not in provider._trace_ids
    assert ("early-title-abc", "root") not in provider._turn_counts
    assert ("early-title-abc", "root") not in provider._gen_counters
    assert ("early-title-abc", "root") not in provider._turn_spans


def test_langfuse_tracing_provider_cleans_up_standalone_llm_call_failures(
    monkeypatch: Any,
) -> None:
    """独立 LLM 调用失败时走的是 on_llm_error，不是 on_llm_response——两条
    路径都要清理，否则模型/网络反复失败时（每次尝试都是一个新的合成
    chat_run_id）比成功路径泄漏得更快（见 PR #1773 review 意见）。"""
    _install_fake_langfuse(monkeypatch)

    provider = LangfuseTracingProvider(
        public_key="pk-lf",
        secret_key="sk-lf",
        host="http://langfuse.local",
    )

    provider.on_llm_request(
        session_id="session-1",
        chat_run_id="early-title-xyz",
        loop_name="root",
        messages=[{"role": "user", "content": "帮我写一份季度报告"}],
        tools=None,
        model="gpt-test",
    )
    provider.on_llm_error(
        session_id="session-1",
        chat_run_id="early-title-xyz",
        loop_name="root",
        error=TimeoutError("boom"),
        duration_ms=5.0,
    )

    assert "early-title-xyz" not in provider._trace_ids
    assert ("early-title-xyz", "root") not in provider._turn_counts
    assert ("early-title-xyz", "root") not in provider._gen_counters
    assert ("early-title-xyz", "root") not in provider._turn_spans


def test_langfuse_tracing_provider_tags_standalone_trace_with_session_id(
    monkeypatch: Any,
) -> None:
    """standalone 调用（没有 on_chat_start）之前会把 session_id 直接丢弃，
    创建出来的 trace 完全没打上 session_id——只有 on_chat_start 会调用
    update_trace(session_id=...)，所以这类 trace 在 Langfuse 里按会话过滤时
    永远找不到（见 PR #1772 review 意见）。"""
    _install_fake_langfuse(monkeypatch)

    provider = LangfuseTracingProvider(
        public_key="pk-lf",
        secret_key="sk-lf",
        host="http://langfuse.local",
    )

    provider.on_llm_request(
        session_id="session-1",
        chat_run_id="early-title-abc",
        loop_name="root",
        messages=[{"role": "user", "content": "帮我写一份季度报告"}],
        tools=None,
        model="gpt-test",
    )

    turn_span = provider._turn_spans[("early-title-abc", "root")]
    assert turn_span.trace_updates == [{"session_id": "session-1"}]


def test_langfuse_tracing_provider_skips_cleanup_for_shared_empty_chat_run_id(
    monkeypatch: Any,
) -> None:
    """没带 X-Trace-Chat-Run-Id 的 standalone 调用 chat_run_id 永远是空
    字符串，两个完全不相关的并发调用（比如两个不同会话同时跑
    MemoryManagerAgent）会共享同一个 ("", loop_name) key。如果按早期标题
    那次的清理逻辑清掉这个共享 key，第一个调用结束时会把还在飞的第二个
    调用的计数器提前清空，导致它的响应处理找不到自己的 generation——
    比"什么都不清理、一直留着"更糟（见 PR #1773 review 意见）。"""
    _install_fake_langfuse(monkeypatch)

    provider = LangfuseTracingProvider(
        public_key="pk-lf",
        secret_key="sk-lf",
        host="http://langfuse.local",
    )

    provider.on_llm_request(
        session_id="session-1",
        chat_run_id="",
        loop_name="root",
        messages=[{"role": "user", "content": "无 trace 上下文的调用"}],
        tools=None,
        model="gpt-test",
    )
    provider.on_llm_response(
        session_id="session-1",
        chat_run_id="",
        loop_name="root",
        response={"content": "ok"},
        duration_ms=1.0,
    )

    assert ("", "root") in provider._gen_counters
    assert "" in provider._trace_ids
