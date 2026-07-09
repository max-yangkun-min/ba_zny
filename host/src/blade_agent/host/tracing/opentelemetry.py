"""OpenTelemetry tracing provider for runtime-stage diagnostics."""

from __future__ import annotations

import logging
import time
from typing import Any

logger = logging.getLogger(__name__)


def _safe_attributes(values: dict[str, Any]) -> dict[str, str | int | float | bool]:
    attrs: dict[str, str | int | float | bool] = {}
    for key, value in values.items():
        if value is None:
            continue
        if isinstance(value, str | int | float | bool):
            attrs[key] = value
        else:
            attrs[key] = str(value)
    return attrs


def _content_len(message: dict[str, Any]) -> int:
    content = message.get("content")
    if isinstance(content, str):
        return len(content)
    if isinstance(content, list):
        return sum(len(str(item)) for item in content)
    return 0


class OpenTelemetryTracingProvider:
    """Report chat, LLM, and tool lifecycle spans to an OTLP endpoint."""

    def __init__(self, *, service_name: str = "blade-agent") -> None:
        from opentelemetry import trace
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor

        resource = Resource.create({"service.name": service_name})
        self._provider = TracerProvider(resource=resource)
        self._provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
        self._tracer = self._provider.get_tracer("blade_agent.host")
        self._trace = trace
        self._chat_spans: dict[str, Any] = {}
        self._llm_spans: dict[tuple[str, str, str], Any] = {}
        self._tool_spans: dict[tuple[str, str, str], Any] = {}

    def _llm_key(self, chat_run_id: str, loop_name: str, llm_request_id: str) -> tuple[str, str, str]:
        return (chat_run_id, loop_name, llm_request_id or loop_name)

    def _tool_key(self, chat_run_id: str, loop_name: str, tool_call_id: str, tool_name: str) -> tuple[str, str, str]:
        return (chat_run_id, loop_name, tool_call_id or tool_name)

    def _parent_context(self, chat_run_id: str) -> Any | None:
        root_span = self._chat_spans.get(chat_run_id)
        if root_span is None:
            return None
        return self._trace.set_span_in_context(root_span)

    def _start_child(
        self,
        name: str,
        *,
        chat_run_id: str,
        attributes: dict[str, Any],
        start_time: int | None = None,
    ) -> Any:
        return self._tracer.start_span(
            name,
            context=self._parent_context(chat_run_id),
            attributes=_safe_attributes(attributes),
            start_time=start_time,
        )

    def on_chat_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        try:
            chat_start_time_ns = time.time_ns()
            total_prestart_ms = metadata.get("total_pre_chat_start_ms")
            root_start_time_ns = (
                chat_start_time_ns - int(float(total_prestart_ms) * 1_000_000)
                if isinstance(total_prestart_ms, int | float) and total_prestart_ms > 0
                else chat_start_time_ns
            )
            span = self._tracer.start_span(
                "chat.run",
                start_time=root_start_time_ns,
                attributes=_safe_attributes(
                    {
                        "blade.session_id": session_id,
                        "blade.chat_run_id": chat_run_id,
                        "blade.loop_name": loop_name,
                        "blade.mode": metadata.get("mode"),
                        "blade.model": metadata.get("model"),
                    }
                ),
            )
            self._chat_spans[chat_run_id] = span
            for key, value in metadata.items():
                if key.endswith("_ms") and isinstance(value, int | float):
                    duration_ns = max(int(float(value) * 1_000_000), 0)
                    span.set_attribute(f"blade.stage.{key}", float(value))
                    stage = self._start_child(
                        f"stage.{key.removesuffix('_ms')}",
                        chat_run_id=chat_run_id,
                        attributes={
                            "blade.session_id": session_id,
                            "blade.chat_run_id": chat_run_id,
                            "blade.loop_name": loop_name,
                            "blade.duration_ms": float(value),
                        },
                        start_time=chat_start_time_ns - duration_ns,
                    )
                    stage.end(end_time=chat_start_time_ns)
        except Exception:
            logger.warning("OpenTelemetry on_chat_start failed", exc_info=True)

    def on_chat_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        try:
            del session_id, loop_name
            for key in tuple(self._llm_spans):
                if key[0] == chat_run_id:
                    span = self._llm_spans.pop(key)
                    span.end()
            for key in tuple(self._tool_spans):
                if key[0] == chat_run_id:
                    span = self._tool_spans.pop(key)
                    span.end()
            span = self._chat_spans.pop(chat_run_id, None)
            if span is not None:
                status = str(metadata.get("status") or "unknown")
                span.set_attribute("blade.status", status)
                duration_ms = metadata.get("duration_ms")
                if isinstance(duration_ms, int | float):
                    span.set_attribute("blade.duration_ms", float(duration_ms))
                if status == "failed":
                    from opentelemetry.trace import Status, StatusCode

                    span.set_status(Status(StatusCode.ERROR))
                span.end()
        except Exception:
            logger.warning("OpenTelemetry on_chat_end failed", exc_info=True)

    def on_llm_request(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str,
        llm_request_id: str = "",
    ) -> None:
        try:
            span = self._start_child(
                "llm.request",
                chat_run_id=chat_run_id,
                attributes={
                    "blade.session_id": session_id,
                    "blade.chat_run_id": chat_run_id,
                    "blade.loop_name": loop_name,
                    "blade.model": model,
                    "blade.message_count": len(messages),
                    "blade.last_message_content_len": _content_len(messages[-1]) if messages else 0,
                    "blade.tool_count": len(tools or []),
                },
            )
            self._llm_spans[self._llm_key(chat_run_id, loop_name, llm_request_id)] = span
        except Exception:
            logger.warning("OpenTelemetry on_llm_request failed", exc_info=True)

    def on_llm_response(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        response: dict[str, Any],
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None:
        try:
            del session_id
            span = self._llm_spans.pop(self._llm_key(chat_run_id, loop_name, llm_request_id), None)
            if span is None:
                return
            span.set_attribute("blade.duration_ms", duration_ms)
            span.set_attribute("blade.content_len", len(str(response.get("content") or "")))
            span.set_attribute("blade.tool_call_count", len(response.get("tool_calls") or []))
            usage = response.get("_usage")
            if isinstance(usage, dict):
                for key, value in usage.items():
                    if isinstance(value, int | float):
                        span.set_attribute(f"blade.usage.{key}", value)
            span.end()
        except Exception:
            logger.warning("OpenTelemetry on_llm_response failed", exc_info=True)

    def on_llm_error(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        error: Exception,
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None:
        try:
            del session_id
            span = self._llm_spans.pop(self._llm_key(chat_run_id, loop_name, llm_request_id), None)
            if span is None:
                return
            from opentelemetry.trace import Status, StatusCode

            span.record_exception(error)
            span.set_status(Status(StatusCode.ERROR, str(error)))
            span.set_attribute("blade.duration_ms", duration_ms)
            span.end()
        except Exception:
            logger.warning("OpenTelemetry on_llm_error failed", exc_info=True)

    def on_tool_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        tool_name: str,
        arguments: dict[str, Any],
        tool_call_id: str = "",
    ) -> None:
        try:
            span = self._start_child(
                "tool.run",
                chat_run_id=chat_run_id,
                attributes={
                    "blade.session_id": session_id,
                    "blade.chat_run_id": chat_run_id,
                    "blade.loop_name": loop_name,
                    "blade.tool_call_id": tool_call_id,
                    "blade.tool_name": tool_name,
                    "blade.argument_keys": ",".join(sorted(str(key) for key in arguments)),
                },
            )
            self._tool_spans[self._tool_key(chat_run_id, loop_name, tool_call_id, tool_name)] = span
        except Exception:
            logger.warning("OpenTelemetry on_tool_start failed", exc_info=True)

    def on_tool_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        tool_name: str,
        result: str,
        is_error: bool,
        duration_ms: float,
        tool_call_id: str = "",
    ) -> None:
        try:
            del session_id, result
            key = self._tool_key(chat_run_id, loop_name, tool_call_id, tool_name)
            span = self._tool_spans.pop(key, None)
            if span is None:
                return
            span.set_attribute("blade.duration_ms", duration_ms)
            span.set_attribute("blade.is_error", is_error)
            if is_error:
                from opentelemetry.trace import Status, StatusCode

                span.set_status(Status(StatusCode.ERROR))
            span.end()
        except Exception:
            logger.warning("OpenTelemetry on_tool_end failed", exc_info=True)

    def get_extra_headers(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
    ) -> dict[str, str]:
        del session_id, chat_run_id, loop_name
        return {}

    def flush(self) -> None:
        try:
            self._provider.force_flush()
        except Exception:
            logger.warning("OpenTelemetry flush failed", exc_info=True)
