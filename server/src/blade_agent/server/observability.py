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

from prometheus_client import (
    CONTENT_TYPE_LATEST,
    CollectorRegistry,
    Counter,
    Gauge,
    Histogram,
)
from prometheus_client import generate_latest as prometheus_generate_latest

logger = logging.getLogger(__name__)

METRICS_CONTENT_TYPE = CONTENT_TYPE_LATEST
SERVICE_NAME = os.environ.get("BLADE_OBSERVABILITY_SERVICE_NAME", "blade-agent")

_registry = CollectorRegistry(auto_describe=True)

# Go runner is the only producer of the historic chat/runtime metric families.
# Python still observes native playback/runtime events under distinct names.

_chat_active = Gauge(
    "blade_agent_native_chat_active",
    "Number of chats currently running in this server process.",
    registry=_registry,
)
_chat_started_total = Counter(
    "blade_agent_native_chat_started_total",
    "Total accepted chat runs.",
    ["source"],
    registry=_registry,
)
_chat_completed_total = Counter(
    "blade_agent_native_chat_completed_total",
    "Total completed chat runs by status.",
    ["status"],
    registry=_registry,
)
_chat_duration = Histogram(
    "blade_agent_native_chat_duration_seconds",
    "Chat run duration in seconds.",
    ["status"],
    buckets=(0.5, 1, 2, 5, 10, 20, 60, 120, 300, 600),
    registry=_registry,
)
_chat_setup_duration = Histogram(
    "blade_agent_server_chat_setup_duration_seconds",
    "Socket chat:send setup duration before Engine.chat starts.",
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5),
    registry=_registry,
)
_agent_stage_duration = Histogram(
    "blade_agent_server_stage_duration_seconds",
    "Agent runtime stage duration in seconds.",
    ["stage"],
    buckets=(0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30),
    registry=_registry,
)
_llm_delta_chars_total = Counter(
    "blade_agent_native_llm_delta_chars_total",
    "Total streamed LLM content characters observed by the server.",
    registry=_registry,
)
_llm_delta_events_total = Counter(
    "blade_agent_native_llm_delta_events_total",
    "Total streamed LLM content delta events observed by the server.",
    registry=_registry,
)
_stream_first_delta = Histogram(
    "blade_agent_native_stream_first_delta_seconds",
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
# Per-endpoint latency. The route-family histogram above answers "which area is
# slow" with 20 coarse buckets; this one answers "which interface is slow" by
# labelling with the router's own path template (e.g.
# /api/sessions/{session_id}/messages). It is additive: the family metric keeps
# its old labels so existing dashboards and alerts do not change meaning.
#
# The label is the *template*, never the raw path. A raw path carries session
# ids, project ids and file names, so every request would mint a new series and
# the label space would grow without bound. Status is included because a slow
# 4xx/5xx is a different problem from a slow 200 and operators need to split
# them without a second metric.
#
# Buckets are deliberately coarser than the family histogram, and the number of
# them is a hard budget rather than a tuning preference. The Go gateway refuses
# any Python exposition larger than maxPythonMetricsBytes (8 MiB, see
# ba/internal/metrics/python.go) and drops the *entire* worker body when it is
# exceeded, so an over-sized metric here would silently remove every Python
# metric from the scrape, not just its own. Each combination costs one line per
# bucket plus _sum/_count/_created, and with ~601 method+template pairs times
# the status values actually observed this adds up fast: at 14 buckets the
# exposition measured 8.4 MiB and already exceeded the cap; the current seven
# buckets measure about 5.7 MiB. If you add buckets or labels here, re-estimate
# before merging; the failure is silent.
#
# The top finite bucket only needs to cover ordinary slow requests, because
# long-lived transports (Socket.IO polling, SSE) are excluded before they reach
# this metric, see http_metrics. A few seconds to tens of seconds is the range
# that matters; do not add 60/120 buckets to chase connection lifetimes that are
# deliberately not recorded.
_http_endpoint_duration = Histogram(
    "blade_agent_http_endpoint_duration_seconds",
    "HTTP request duration in seconds by matched route template.",
    ["endpoint", "method", "status"],
    # Local and upstream statuses on proxy routes each need their own series.
    # Five finite bounds retain useful latency detail while keeping the full
    # exposition below the gateway's scrape cap (see test_http_metrics).
    buckets=(0.025, 0.1, 0.5, 2, 10),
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


def observe_chat_send_accepted(
    *, session_id: str, source: str, setup_ms: float, native: bool
) -> None:
    if native:
        _pending_chat_sources[session_id] = source if source in {"ui", "sdk"} else "unknown"
    _chat_setup_duration.observe(max(setup_ms, 0.0) / 1000.0)


def observe_chat_event(
    event_type: str, session_id: str, payload: dict[str, Any]
) -> None:
    now = time.monotonic()
    if event_type == "chat:start":
        _chat_starts[session_id] = now
        _first_delta_seen.discard(session_id)
        _chat_started_total.labels(
            source=_pending_chat_sources.pop(session_id, "internal")
        ).inc()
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
    safe_event = (
        event if event in {"turn_events_apply", "turn_patch_apply"} else "other"
    )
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
        _agent_stage_duration.labels(stage=stage).observe(
            max(time.monotonic() - started, 0.0)
        )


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


def observe_http_request(
    route: str, method: str, status: str, duration_seconds: float
) -> None:
    """记录一次已完成的 HTTP 请求。

    ``status`` 已由 HTTPMetrics 归一为有界标签：平台注册状态码保持精确值，
    上游透传状态只保留分级，避免用户应用生成无界 series。
    """
    _http_requests_total.labels(route=route, method=method, status=status).inc()
    _http_request_duration.labels(route=route, method=method).observe(
        max(duration_seconds, 0.0)
    )


def observe_http_endpoint(
    endpoint: str, method: str, status: str, duration_seconds: float
) -> None:
    """记录一次已完成的 HTTP 请求，按路由模板区分接口。

    ``endpoint`` 必须是路由模板而不是原始路径：原始路径带 session id / 文件名，
    每个请求都会新开一条 series，把 Prometheus 的标签空间撑爆。调用方负责在拿不到
    模板时退回一个固定值（见 http_metrics.endpoint_label）。

    ``status`` 同理必须收敛过（见 http_metrics.status_label）：这个指标每个组合占
    一整组 bucket 行，状态码不受控会直接把暴露体撑过网关上限。
    """
    _http_endpoint_duration.labels(
        endpoint=endpoint, method=method, status=status
    ).observe(max(duration_seconds, 0.0))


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
            "pyroscope_configured": bool(
                os.environ.get("PYROSCOPE_SERVER_ADDRESS", "").strip()
            ),
            "py_spy_installed": shutil.which("py-spy") is not None,
        },
    }
