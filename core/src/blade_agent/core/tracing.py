"""Tracing-aware LLM client decorator."""

from __future__ import annotations

import time
import uuid
from collections.abc import Callable
from typing import Any, Mapping

from .protocols.llm import LLMClient
from .protocols.tracing import TracingProvider
from .runtime.types import LLMRequestConfig

_TRACE_HEADER_PREFIX = "X-Trace-"
TRACE_SESSION_ID_HEADER = "X-Trace-Session-Id"
TRACE_CHAT_RUN_ID_HEADER = "X-Trace-Chat-Run-Id"
TRACE_LOOP_NAME_HEADER = "X-Trace-Loop-Name"
TRACE_SOURCE_HEADER = "X-Trace-Source"
SESSION_ID_HEADER = "X-Session-ID"


def build_trace_headers(
    session_id: str,
    chat_run_id: str,
    loop_name: str,
    *,
    source: str = "ui",
) -> dict[str, str]:
    return {
        SESSION_ID_HEADER: session_id,
        TRACE_SESSION_ID_HEADER: session_id,
        TRACE_CHAT_RUN_ID_HEADER: chat_run_id,
        TRACE_LOOP_NAME_HEADER: loop_name,
        TRACE_SOURCE_HEADER: source,
    }


def extract_trace_context(headers: Mapping[str, str] | None) -> tuple[str, str, str]:
    if headers is None:
        return "", "", "root"
    session_id = str(headers.get(TRACE_SESSION_ID_HEADER, "") or "")
    chat_run_id = str(headers.get(TRACE_CHAT_RUN_ID_HEADER, "") or "")
    loop_name = str(headers.get(TRACE_LOOP_NAME_HEADER, "root") or "root")
    return session_id, chat_run_id, loop_name


def strip_trace_headers(headers: Mapping[str, str] | None) -> dict[str, str]:
    if headers is None:
        return {}
    outbound_headers = {
        str(key): str(value)
        for key, value in headers.items()
        if isinstance(key, str)
        and isinstance(value, str)
        and not key.startswith(_TRACE_HEADER_PREFIX)
    }
    session_id, _, _ = extract_trace_context(headers)
    if session_id:
        outbound_headers[SESSION_ID_HEADER] = session_id
    return outbound_headers


class TracingLLMClient:
    """Decorate an LLM client with fail-open tracing callbacks."""

    def __init__(self, inner: LLMClient, provider: TracingProvider) -> None:
        self._inner = inner
        self._provider = provider

    @property
    def default_model(self) -> str:
        return self._inner.default_model

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        return self._inner.prepare_history(messages, config=config)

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
        existing_headers = dict(config.extra_headers or {}) if config is not None else {}
        session_id, chat_run_id, loop_name = extract_trace_context(existing_headers)

        provider_headers: dict[str, str] = {}
        try:
            provider_headers = self._provider.get_extra_headers(
                session_id=session_id,
                chat_run_id=chat_run_id,
                loop_name=loop_name,
            )
        except Exception:
            provider_headers = {}
        if not isinstance(provider_headers, dict):
            provider_headers = {}

        outbound_headers = strip_trace_headers(existing_headers)
        outbound_headers.update(strip_trace_headers(provider_headers))

        inner_wants_trace_headers = bool(
            getattr(self._inner, "_preserve_trace_headers", False)
        )
        inner_headers = outbound_headers
        if inner_wants_trace_headers:
            inner_headers = dict(outbound_headers)
            inner_headers.update(existing_headers)

        if inner_headers:
            if config is None:
                config = LLMRequestConfig(extra_headers=inner_headers)
            else:
                config = config.with_extra_headers(inner_headers)
        elif config is not None and existing_headers != inner_headers:
            config = config.with_extra_headers(None)

        model = (config.model if config is not None else None) or self._inner.default_model
        llm_request_id = uuid.uuid4().hex
        try:
            self._provider.on_llm_request(
                session_id=session_id,
                chat_run_id=chat_run_id,
                loop_name=loop_name,
                messages=messages,
                tools=tools,
                model=model,
                llm_request_id=llm_request_id,
            )
        except Exception:
            pass

        started_at = time.monotonic()
        try:
            response = await self._inner.complete(
                messages,
                tools=tools,
                config=config,
                on_delta=on_delta,
                on_reasoning_delta=on_reasoning_delta,
                on_tool_call_created=on_tool_call_created,
            )
        except Exception as exc:
            duration_ms = (time.monotonic() - started_at) * 1000
            try:
                self._provider.on_llm_error(
                    session_id=session_id,
                    chat_run_id=chat_run_id,
                    loop_name=loop_name,
                    error=exc,
                    duration_ms=duration_ms,
                    llm_request_id=llm_request_id,
                )
            except Exception:
                pass
            raise

        duration_ms = (time.monotonic() - started_at) * 1000
        try:
            self._provider.on_llm_response(
                session_id=session_id,
                chat_run_id=chat_run_id,
                loop_name=loop_name,
                response=response,
                duration_ms=duration_ms,
                llm_request_id=llm_request_id,
            )
        except Exception:
            pass
        return response
