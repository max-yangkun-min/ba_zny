"""LLM client decorator that records business payload logs."""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections.abc import Callable
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass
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
class _RequestCapture:
    body: dict[str, Any]
    url: str | None = None


_REQUEST_CAPTURE: ContextVar[_RequestCapture | None] = ContextVar(
    "blade_llm_request_capture",
    default=None,
)


def capture_final_request(body: dict[str, Any], request_url: str | None) -> None:
    """Capture the exact provider body built by the OpenAI-compatible transport."""
    capture = _REQUEST_CAPTURE.get()
    if capture is None:
        return
    capture.body = deepcopy(body)
    capture.url = request_url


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
        logged_messages = self._inner.prepare_history(messages, config=inner_config)
        capture = _RequestCapture(
            body={
                "model": model,
                "messages": logged_messages,
                "tools": tools or [],
            }
        )
        capture_token = _REQUEST_CAPTURE.set(capture)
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
            _REQUEST_CAPTURE.reset(capture_token)
            usage_dict = (
                response.get("_usage")
                if response is not None and isinstance(response.get("_usage"), dict)
                else None
            )
            summary = (
                PayloadResponseSummary(
                    finish_reason=response.get("_finish_reason"),
                    usage=usage_dict,
                    content_len=len(str(response.get("content") or "")),
                    cached_tokens=_extract_cached_tokens(usage_dict),
                )
                if response is not None
                else None
            )
            if session_id:
                record = PayloadRecord(
                    id=record_id,
                    session_id=session_id,
                    loop_name=loop_name,
                    chat_run_id=chat_run_id or None,
                    model=str(capture.body.get("model") or model),
                    request_body=capture.body,
                    request_url=capture.url,
                    started_at=started_at,
                    finished_at=datetime.now(timezone.utc).isoformat(),
                    source=source,
                )
                try:
                    await self._store.enqueue_completed(
                        record,
                        summary,
                        int((time.monotonic() - started) * 1000),
                        error,
                    )
                except Exception:
                    logger.warning("payload observation enqueue failed", exc_info=True)
        assert response is not None
        return response
