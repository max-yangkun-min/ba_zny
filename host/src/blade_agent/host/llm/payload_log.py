"""LLM client decorator that records business payload logs."""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections.abc import Callable
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.tracing import TRACE_SOURCE_HEADER, extract_trace_context, strip_trace_headers

from ..sessions.payload_log_store import (
    PayloadLogStore,
    PayloadRecord,
    PayloadResponseSummary,
)

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class _ProviderAttempt:
    body: dict[str, Any]
    url: str | None
    started_at: str
    started: float
    response: dict[str, Any] | None = None
    finished_at: str | None = None
    duration_ms: int | None = None
    error: str | None = None


@dataclass(slots=True)
class _RequestCapture:
    url: str | None = None
    attempts: list[_ProviderAttempt] = field(default_factory=list)
    current_attempt: _ProviderAttempt | None = None
    decision_trace: dict[str, Any] | None = None


_REQUEST_CAPTURE: ContextVar[_RequestCapture | None] = ContextVar(
    "blade_llm_request_capture",
    default=None,
)


def capture_final_request(body: dict[str, Any], request_url: str | None) -> None:
    """Capture the exact provider body built by the OpenAI-compatible transport."""
    capture = _REQUEST_CAPTURE.get()
    if capture is None:
        return
    if capture.current_attempt is not None:
        _finish_provider_attempt(capture, None, "provider transport retried")
    capture.url = request_url
    attempt = _ProviderAttempt(
        body=deepcopy(body),
        url=request_url,
        started_at=datetime.now(timezone.utc).isoformat(),
        started=time.monotonic(),
    )
    capture.attempts.append(attempt)
    capture.current_attempt = attempt


def capture_decision_trace(trace: dict[str, Any]) -> None:
    """Record why this request looks the way it does — dialect and repairs.

    The request body alone cannot answer "why this body"; without the decision
    trace, diagnosing a dialect problem is guesswork.
    """
    capture = _REQUEST_CAPTURE.get()
    if capture is None:
        return
    capture.decision_trace = {**(capture.decision_trace or {}), **trace}


def capture_provider_response(
    response: dict[str, Any] | None,
    error: str | None = None,
) -> None:
    """Finish the provider request currently associated with this task."""
    capture = _REQUEST_CAPTURE.get()
    if capture is None or capture.current_attempt is None:
        return
    _finish_provider_attempt(capture, response, error)


def _finish_provider_attempt(
    capture: _RequestCapture,
    response: dict[str, Any] | None,
    error: str | None,
) -> None:
    assert capture.current_attempt is not None
    attempt = capture.current_attempt
    attempt.response = response
    attempt.error = error
    attempt.finished_at = datetime.now(timezone.utc).isoformat()
    attempt.duration_ms = int((time.monotonic() - attempt.started) * 1000)
    capture.current_attempt = None


def _extract_cached_tokens(usage: dict[str, Any] | None) -> int | None:
    if not isinstance(usage, dict):
        return None
    try:
        details = usage.get("prompt_tokens_details")
        if isinstance(details, dict):
            val = details.get("cached_tokens")
            if isinstance(val, int):
                return val
    except Exception:
        logger.debug("failed to extract cached_tokens from usage", exc_info=True)
    return None


class PayloadLoggingLLMClient:
    _preserve_trace_headers = True

    def __init__(self, inner: LLMClient, store: PayloadLogStore) -> None:
        self._inner = inner
        self._store = store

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
        headers = config.extra_headers if config is not None else None
        session_id, chat_run_id, loop_name = extract_trace_context(headers)
        source = str(headers.get(TRACE_SOURCE_HEADER, "ui")) if headers else "ui"
        inner_config = config
        stripped_headers = strip_trace_headers(headers)
        if config is None:
            inner_config = LLMRequestConfig(extra_headers=stripped_headers) if stripped_headers else None
        elif stripped_headers != (headers or {}):
            inner_config = config.with_extra_headers(stripped_headers or None)
        record_id = uuid.uuid4().hex
        started = time.monotonic()
        started_at = datetime.now(timezone.utc).isoformat()
        model = (config.model if config is not None else None) or self._inner.default_model
        capture = _RequestCapture() if session_id else None
        capture_token = _REQUEST_CAPTURE.set(capture) if capture is not None else None
        response: dict[str, Any] | None = None
        error: str | None = None

        try:
            response = await self._inner.complete(
                messages,
                tools=tools,
                config=inner_config,
                on_delta=on_delta,
                on_reasoning_delta=on_reasoning_delta,
                on_tool_call_created=on_tool_call_created,
            )
        except asyncio.CancelledError:
            error = "cancelled"
            raise
        except Exception as exc:
            error = str(exc)
            raise
        finally:
            if capture is not None and capture.current_attempt is not None:
                capture_provider_response(response, error)
            if capture_token is not None:
                _REQUEST_CAPTURE.reset(capture_token)
            if capture is not None and not capture.attempts:
                logged_messages = self._inner.prepare_history(messages, config=inner_config)
                capture.attempts.append(
                    _ProviderAttempt(
                        body={
                            "model": model,
                            "messages": logged_messages,
                            "tools": tools or [],
                        },
                        url=capture.url,
                        started_at=started_at,
                        started=started,
                        response=response,
                        finished_at=datetime.now(timezone.utc).isoformat(),
                        duration_ms=int((time.monotonic() - started) * 1000),
                        error=error,
                    )
                )
            if capture is not None:
                for index, attempt in enumerate(capture.attempts):
                    attempt_response = attempt.response
                    usage_dict = (
                        attempt_response.get("_usage")
                        if attempt_response is not None
                        and isinstance(attempt_response.get("_usage"), dict)
                        else None
                    )
                    summary = (
                        PayloadResponseSummary(
                            finish_reason=attempt_response.get("_finish_reason"),
                            usage=usage_dict,
                            content_len=len(str(attempt_response.get("content") or "")),
                            cached_tokens=_extract_cached_tokens(usage_dict),
                        )
                        if attempt_response is not None
                        else None
                    )
                    record = PayloadRecord(
                        id=record_id if index == 0 else uuid.uuid4().hex,
                        session_id=session_id,
                        loop_name=loop_name,
                        chat_run_id=chat_run_id or None,
                        model=str(attempt.body.get("model") or model),
                        request_body=attempt.body,
                        request_url=attempt.url,
                        started_at=attempt.started_at,
                        finished_at=attempt.finished_at,
                        source=source,
                        decision_trace=capture.decision_trace,
                    )
                    try:
                        await self._store.enqueue_completed(
                            record,
                            summary,
                            attempt.duration_ms,
                            attempt.error,
                        )
                    except Exception:
                        logger.warning("payload observation enqueue failed", exc_info=True)
        assert response is not None
        return response
