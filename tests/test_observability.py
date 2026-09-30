from __future__ import annotations

import pytest

from blade_agent.server import observability


def test_metrics_render_includes_chat_and_stream_metrics() -> None:
    started = observability._chat_started_total.labels(source="ui")._value.get()
    ended = observability._chat_completed_total.labels(status="completed")._value.get()
    chars = observability._llm_delta_chars_total._value.get()
    active = observability._chat_active._value.get()
    observability.observe_chat_send_accepted(session_id="session-obs", source="ui", setup_ms=12.0, native=True)
    observability.observe_chat_event("chat:start", "session-obs", {})
    observability.observe_stream_delta("session-obs", {"content": "hello"})
    observability.observe_stage_duration_ms("build_prompt", 7.5)
    observability.observe_chat_event("chat:end", "session-obs", {"status": "completed"})

    metrics = observability.render_prometheus_metrics().decode("utf-8")

    assert "blade_agent_native_chat_started_total" in metrics
    assert 'blade_agent_native_chat_completed_total{status="completed"}' in metrics
    assert "blade_agent_native_llm_delta_chars_total" in metrics
    assert 'blade_agent_server_stage_duration_seconds_count{stage="build_prompt"}' in metrics
    assert observability._chat_started_total.labels(source="ui")._value.get() == started + 1
    assert observability._chat_completed_total.labels(status="completed")._value.get() == ended + 1
    assert observability._llm_delta_chars_total._value.get() == chars + len("hello")
    assert observability._chat_active._value.get() == active
    # The Go runner owns these historic families. Python must not register or
    # re-emit a second runtime series while observing native/Socket transport.
    for prefix in ("blade_agent_chat_", "blade_agent_llm_delta_", "blade_agent_stage_duration_", "blade_agent_stream_first_delta_"):
        assert not any(line.startswith(prefix) for line in metrics.splitlines())


def test_chat_end_without_start_does_not_change_active_gauge() -> None:
    active_before = observability._chat_active._value.get()

    observability.observe_chat_event("chat:end", "session-without-start", {"status": "failed"})

    assert observability._chat_active._value.get() == active_before


def test_replayed_stream_delta_does_not_count_as_live_llm_metric() -> None:
    chars_before = observability._llm_delta_chars_total._value.get()
    events_before = observability._llm_delta_events_total._value.get()

    observability.observe_chat_event("chat:start", "session-replay-metrics", {})
    observability.observe_stream_delta(
        "session-replay-metrics",
        {"content": "recorded text", "replayed": True},
    )

    assert observability._llm_delta_chars_total._value.get() == chars_before
    assert observability._llm_delta_events_total._value.get() == events_before
    assert "session-replay-metrics" not in observability._first_delta_seen


def test_pyroscope_without_server_address_is_disabled(monkeypatch) -> None:
    monkeypatch.delenv("PYROSCOPE_SERVER_ADDRESS", raising=False)

    assert observability.start_pyroscope_from_env() is False

    status = observability.observability_status()
    assert status["metrics"]["enabled"] is True
    assert status["profiling"]["pyroscope_configured"] is False


@pytest.mark.parametrize("source", ["ui", "sdk", "untrusted-label"])
def test_runner_send_keeps_setup_metrics_without_native_source_state(source: str) -> None:
    safe_source = source if source in {"ui", "sdk"} else "unknown"
    setup_before = observability._registry.get_sample_value("blade_agent_server_chat_setup_duration_seconds_count")
    started_before = observability._chat_started_total.labels(source=safe_source)._value.get()
    pending_before = dict(observability._pending_chat_sources)
    for index in range(3):
        observability.observe_chat_send_accepted(
            session_id=f"runner-setup-{index}", source=source, setup_ms=3.0, native=False,
        )
    assert observability._pending_chat_sources == pending_before
    assert observability._chat_started_total.labels(source=safe_source)._value.get() == started_before
    assert observability._registry.get_sample_value("blade_agent_server_chat_setup_duration_seconds_count") == setup_before + 3

    observability.observe_chat_send_accepted(
        session_id="native-setup", source=source, setup_ms=2.0, native=True,
    )
    assert observability._pending_chat_sources["native-setup"] == safe_source
    observability.observe_chat_event("chat:start", "native-setup", {})
    assert "native-setup" not in observability._pending_chat_sources
    assert observability._chat_started_total.labels(source=safe_source)._value.get() == started_before + 1
    observability.observe_chat_event("chat:end", "native-setup", {"status": "completed"})
    assert "untrusted-label" not in observability.render_prometheus_metrics().decode()
