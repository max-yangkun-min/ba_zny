"""Long-running observability primitives for the server process."""

from __future__ import annotations

import asyncio
import logging
import os
import shutil
import time
from collections.abc import Awaitable, Callable
from contextlib import contextmanager
from typing import Any

from prometheus_client import CONTENT_TYPE_LATEST, CollectorRegistry, Counter, Gauge, Histogram
from prometheus_client import generate_latest as prometheus_generate_latest

logger = logging.getLogger(__name__)

METRICS_CONTENT_TYPE = CONTENT_TYPE_LATEST
SERVICE_NAME = os.environ.get("BLADE_OBSERVABILITY_SERVICE_NAME", "blade-agent")

_registry = CollectorRegistry(auto_describe=True)

_chat_active = Gauge(
    "blade_agent_chat_active",
    "Number of chats currently running in this server process.",
    registry=_registry,
)
_chat_started_total = Counter(
    "blade_agent_chat_started_total",
    "Total accepted chat runs.",
    ["source"],
    registry=_registry,
)
_chat_completed_total = Counter(
    "blade_agent_chat_completed_total",
    "Total completed chat runs by status.",
    ["status"],
    registry=_registry,
)
_chat_duration = Histogram(
    "blade_agent_chat_duration_seconds",
    "Chat run duration in seconds.",
    ["status"],
    buckets=(0.5, 1, 2, 5, 10, 20, 60, 120, 300, 600),
    registry=_registry,
)
_chat_setup_duration = Histogram(
    "blade_agent_chat_setup_duration_seconds",
    "Socket chat:send setup duration before Engine.chat starts.",
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5),
    registry=_registry,
)
_agent_stage_duration = Histogram(
    "blade_agent_stage_duration_seconds",
    "Agent runtime stage duration in seconds.",
    ["stage"],
    buckets=(0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30),
    registry=_registry,
)
_llm_delta_chars_total = Counter(
    "blade_agent_llm_delta_chars_total",
    "Total streamed LLM content characters observed by the server.",
    registry=_registry,
)
_llm_delta_events_total = Counter(
    "blade_agent_llm_delta_events_total",
    "Total streamed LLM content delta events observed by the server.",
    registry=_registry,
)
_stream_first_delta = Histogram(
    "blade_agent_stream_first_delta_seconds",
    "Seconds from chat start to the first LLM content delta.",
    buckets=(0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 60),
    registry=_registry,
)
_socket_emit_total = Counter(
    "blade_agent_socket_emit_total",
    "Total Socket.IO emits produced by observability-instrumented paths.",
    ["channel"],
    registry=_registry,
)
_socket_payload_bytes = Histogram(
    "blade_agent_socket_payload_bytes",
    "Serialized Socket.IO payload size in bytes.",
    ["channel"],
    buckets=(128, 512, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576),
    registry=_registry,
)
_frontend_stream_events_total = Counter(
    "blade_agent_frontend_stream_events_total",
    "Frontend stream telemetry events posted by Agent Kit.",
    ["event"],
    registry=_registry,
)
_frontend_latency = Histogram(
    "blade_agent_frontend_latency_seconds",
    "Frontend stream telemetry latency in seconds.",
    ["event"],
    buckets=(0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5),
    registry=_registry,
)
_event_loop_lag = Histogram(
    "blade_agent_event_loop_lag_seconds",
    "Asyncio event loop scheduling lag in seconds.",
    buckets=(0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5),
    registry=_registry,
)
_pyroscope_enabled = Gauge(
    "blade_agent_pyroscope_enabled",
    "Whether Pyroscope continuous profiling was configured successfully.",
    registry=_registry,
)
# HTTP layer. The Go gateway measures the same requests at its own boundary, so
# these two series differ by exactly the gateway's own overhead: comparing them
# separates "Python is slow" from "the hop to Python is slow".
_http_requests_total = Counter(
    "blade_agent_http_requests_total",
    "Total HTTP requests served by the Python server.",
    ["route", "method", "status"],
    registry=_registry,
)
_http_request_duration = Histogram(
    "blade_agent_http_request_duration_seconds",
    "HTTP request duration in seconds as observed inside the Python server.",
    ["route", "method"],
    buckets=(0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60),
    registry=_registry,
)
_http_in_flight = Gauge(
    "blade_agent_http_in_flight_requests",
    "HTTP requests currently being served by the Python server.",
    registry=_registry,
)
_http_rejected_total = Counter(
    "blade_agent_http_admission_rejected_total",
    "Requests rejected by the Python admission budgets.",
    ["group", "kind", "route"],
    registry=_registry,
)
_http_admission_active = Gauge(
    "blade_agent_http_admission_active_requests",
    "Requests currently holding a Python admission lease, by pool.",
    ["group"],
    registry=_registry,
)

_chat_starts: dict[str, float] = {}
_pending_chat_sources: dict[str, str] = {}
_first_delta_seen: set[str] = set()
_pyroscope_started = False


def render_prometheus_metrics() -> bytes:
    return prometheus_generate_latest(_registry)


def observe_chat_send_accepted(*, session_id: str, source: str, setup_ms: float) -> None:
    _pending_chat_sources[session_id] = source if source in {"ui", "sdk"} else "unknown"
    _chat_setup_duration.observe(max(setup_ms, 0.0) / 1000.0)


def observe_chat_event(event_type: str, session_id: str, payload: dict[str, Any]) -> None:
    now = time.monotonic()
    if event_type == "chat:start":
        _chat_starts[session_id] = now
        _first_delta_seen.discard(session_id)
        _chat_started_total.labels(source=_pending_chat_sources.pop(session_id, "internal")).inc()
        _chat_active.inc()
        return
    if event_type == "chat:end":
        status = str(payload.get("status") or "unknown")
        started = _chat_starts.pop(session_id, None)
        _pending_chat_sources.pop(session_id, None)
        _first_delta_seen.discard(session_id)
        if started is None:
            return
        _chat_completed_total.labels(status=status).inc()
        _chat_duration.labels(status=status).observe(max(now - started, 0.0))
        try:
            _chat_active.dec()
        except ValueError:
            _chat_active.set(0)


def observe_stream_delta(session_id: str, payload: dict[str, Any]) -> None:
    if payload.get("replayed") is True:
        return
    content = payload.get("content")
    if not isinstance(content, str) or not content:
        return
    _llm_delta_events_total.inc()
    _llm_delta_chars_total.inc(len(content))
    if session_id not in _first_delta_seen:
        started = _chat_starts.get(session_id)
        if started is not None:
            _stream_first_delta.observe(max(time.monotonic() - started, 0.0))
        _first_delta_seen.add(session_id)


def observe_socket_emit(channel: str, size_bytes: int) -> None:
    """记录一次 socket 发送。

    调用方在分帧时已经算出过字节数，这里直接复用，不再把整个 payload 重新
    序列化一遍——那等于把发送路径上最贵的一步平白做两次。
    """
    _socket_emit_total.labels(channel=channel).inc()
    _socket_payload_bytes.labels(channel=channel).observe(size_bytes)


def observe_frontend_event(event: str, latency_ms: float | None = None) -> None:
    safe_event = event if event in {"turn_events_apply", "turn_patch_apply"} else "other"
    _frontend_stream_events_total.labels(event=safe_event).inc()
    if latency_ms is not None and latency_ms >= 0:
        _frontend_latency.labels(event=safe_event).observe(latency_ms / 1000.0)


def observe_stage_duration_ms(stage: str, duration_ms: float | None) -> None:
    if duration_ms is None or duration_ms < 0:
        return
    _agent_stage_duration.labels(stage=stage).observe(duration_ms / 1000.0)


@contextmanager
def observe_stage(stage: str):
    started = time.monotonic()
    try:
        yield
    finally:
        _agent_stage_duration.labels(stage=stage).observe(max(time.monotonic() - started, 0.0))


async def observe_async_stage(stage: str, fn: Callable[[], Awaitable[Any]]) -> Any:
    with observe_stage(stage):
        return await fn()


async def run_event_loop_lag_monitor(interval_seconds: float = 1.0) -> None:
    expected = time.monotonic() + interval_seconds
    while True:
        await asyncio.sleep(interval_seconds)
        now = time.monotonic()
        _event_loop_lag.observe(max(now - expected, 0.0))
        expected = now + interval_seconds


def start_pyroscope_from_env() -> bool:
    """Start Pyroscope if PYROSCOPE_SERVER_ADDRESS is configured."""

    global _pyroscope_started
    if _pyroscope_started:
        return True
    server_address = os.environ.get("PYROSCOPE_SERVER_ADDRESS", "").strip()
    if not server_address:
        _pyroscope_enabled.set(0)
        return False
    try:
        import pyroscope

        app_name = os.environ.get("PYROSCOPE_APPLICATION_NAME", SERVICE_NAME)
        sample_rate_raw = os.environ.get("PYROSCOPE_SAMPLE_RATE", "100")
        try:
            sample_rate = int(sample_rate_raw)
        except ValueError:
            sample_rate = 100
        pyroscope.configure(
            application_name=app_name,
            server_address=server_address,
            sample_rate=max(sample_rate, 1),
            enable_logging=os.environ.get("PYROSCOPE_ENABLE_LOGGING") == "1",
            tags={
                "service": SERVICE_NAME,
                "deployment": os.environ.get("BLADE_DEPLOYMENT", "unknown"),
            },
        )
    except Exception:
        _pyroscope_enabled.set(0)
        logger.warning("Pyroscope profiling initialization failed", exc_info=True)
        return False
    _pyroscope_started = True
    _pyroscope_enabled.set(1)
    logger.info("Pyroscope profiling enabled: server=%s", server_address)
    return True


def observe_http_request(route: str, method: str, status: int, duration_seconds: float) -> None:
    """记录一次已完成的 HTTP 请求。

    status 用整数而不是 "2xx" 这类聚合值：排障时要区分 404 和 403，而标签基数
    由 route 限定，多出的状态码组合是有限且稳定的。
    """
    _http_requests_total.labels(route=route, method=method, status=str(status)).inc()
    _http_request_duration.labels(route=route, method=method).observe(max(duration_seconds, 0.0))


def observe_http_in_flight(delta: int) -> None:
    """调整在途请求数。

    用 inc/dec 而不是 set：多个 worker 各自持有自己的 gauge，set 会把并发量写成
    最后一次观察到的值，看起来像并发被“重置”了。
    """
    if delta >= 0:
        _http_in_flight.inc()
    else:
        # 计数器不允许为负；并发归零后多余的 dec 只可能是重复释放。
        try:
            _http_in_flight.dec()
        except ValueError:
            _http_in_flight.set(0)


def observe_http_admission_rejection(group: str, kind: str, route: str) -> None:
    _http_rejected_total.labels(group=group, kind=kind, route=route).inc()


def observe_http_admission_active(group: str, active: int) -> None:
    _http_admission_active.labels(group=group).set(active)


def observability_status() -> dict[str, Any]:
    return {
        "metrics": {"enabled": True, "path": "/metrics"},
        "profiling": {
            "pyroscope_enabled": bool(_pyroscope_started),
            "pyroscope_configured": bool(os.environ.get("PYROSCOPE_SERVER_ADDRESS", "").strip()),
            "py_spy_installed": shutil.which("py-spy") is not None,
        },
    }
