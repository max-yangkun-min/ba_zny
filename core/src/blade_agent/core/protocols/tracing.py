"""Tracing provider protocol and fail-open composite implementation."""

from __future__ import annotations

import logging
from typing import Any, Protocol, runtime_checkable

logger = logging.getLogger(__name__)


@runtime_checkable
class TracingProvider(Protocol):
    """Tracing backend protocol for chat, LLM, and tool lifecycle events."""

    def on_chat_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None: ...

    def on_chat_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None: ...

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
    ) -> None: ...

    def on_llm_response(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        response: dict[str, Any],
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None: ...

    def on_llm_error(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        error: Exception,
        duration_ms: float,
        llm_request_id: str = "",
    ) -> None: ...

    def on_tool_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        tool_name: str,
        arguments: dict[str, Any],
        tool_call_id: str = "",
    ) -> None: ...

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
    ) -> None: ...

    def get_extra_headers(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
    ) -> dict[str, str]: ...

    def flush(self) -> None: ...


class CompositeTracingProvider:
    """Broadcast tracing events to multiple providers with fail-open semantics."""

    def __init__(self, providers: list[TracingProvider]) -> None:
        self._providers = tuple(providers)

    def _warn(self, provider: TracingProvider, method_name: str) -> None:
        logger.warning(
            "Tracing provider %s.%s failed",
            type(provider).__name__,
            method_name,
            exc_info=True,
        )

    def on_chat_start(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        for provider in self._providers:
            try:
                provider.on_chat_start(
                    session_id=session_id,
                    chat_run_id=chat_run_id,
                    loop_name=loop_name,
                    metadata=metadata,
                )
            except Exception:
                self._warn(provider, "on_chat_start")

    def on_chat_end(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
        metadata: dict[str, Any],
    ) -> None:
        for provider in self._providers:
            try:
                provider.on_chat_end(
                    session_id=session_id,
                    chat_run_id=chat_run_id,
                    loop_name=loop_name,
                    metadata=metadata,
                )
            except Exception:
                self._warn(provider, "on_chat_end")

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
        for provider in self._providers:
            try:
                provider.on_llm_request(
                    session_id=session_id,
                    chat_run_id=chat_run_id,
                    loop_name=loop_name,
                    llm_request_id=llm_request_id,
                    messages=messages,
                    tools=tools,
                    model=model,
                )
            except Exception:
                self._warn(provider, "on_llm_request")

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
        for provider in self._providers:
            try:
                provider.on_llm_response(
                    session_id=session_id,
                    chat_run_id=chat_run_id,
                    loop_name=loop_name,
                    llm_request_id=llm_request_id,
                    response=response,
                    duration_ms=duration_ms,
                )
            except Exception:
                self._warn(provider, "on_llm_response")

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
        for provider in self._providers:
            try:
                provider.on_llm_error(
                    session_id=session_id,
                    chat_run_id=chat_run_id,
                    loop_name=loop_name,
                    llm_request_id=llm_request_id,
                    error=error,
                    duration_ms=duration_ms,
                )
            except Exception:
                self._warn(provider, "on_llm_error")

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
        for provider in self._providers:
            try:
                provider.on_tool_start(
                    session_id=session_id,
                    chat_run_id=chat_run_id,
                    loop_name=loop_name,
                    tool_call_id=tool_call_id,
                    tool_name=tool_name,
                    arguments=arguments,
                )
            except Exception:
                self._warn(provider, "on_tool_start")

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
        for provider in self._providers:
            try:
                provider.on_tool_end(
                    session_id=session_id,
                    chat_run_id=chat_run_id,
                    loop_name=loop_name,
                    tool_call_id=tool_call_id,
                    tool_name=tool_name,
                    result=result,
                    is_error=is_error,
                    duration_ms=duration_ms,
                )
            except Exception:
                self._warn(provider, "on_tool_end")

    def get_extra_headers(
        self,
        *,
        session_id: str,
        chat_run_id: str,
        loop_name: str,
    ) -> dict[str, str]:
        headers: dict[str, str] = {}
        for provider in self._providers:
            try:
                headers.update(
                    provider.get_extra_headers(
                        session_id=session_id,
                        chat_run_id=chat_run_id,
                        loop_name=loop_name,
                    )
                )
            except Exception:
                self._warn(provider, "get_extra_headers")
        return headers

    def flush(self) -> None:
        for provider in self._providers:
            try:
                provider.flush()
            except Exception:
                self._warn(provider, "flush")
