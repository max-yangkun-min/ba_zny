from __future__ import annotations

from blade_agent.server import observability


def test_metrics_render_includes_chat_and_stream_metrics() -> None:
    observability.observe_chat_send_accepted(session_id="session-obs", source="ui", setup_ms=12.0)
    observability.observe_chat_event("chat:start", "session-obs", {})
    observability.observe_stream_delta("session-obs", {"content": "hello"})
    observability.observe_stage_duration_ms("build_prompt", 7.5)
    observability.observe_chat_event("chat:end", "session-obs", {"status": "completed"})

    metrics = observability.render_prometheus_metrics().decode("utf-8")

    assert "blade_agent_chat_started_total" in metrics
    assert 'blade_agent_chat_completed_total{status="completed"}' in metrics
    assert "blade_agent_llm_delta_chars_total" in metrics
    assert 'blade_agent_stage_duration_seconds_count{stage="build_prompt"}' in metrics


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
