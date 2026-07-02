"""LLM client decorator that records business payload logs."""

from __future__ import annotations

import logging
import time
import uuid
from collections.abc import Callable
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
        session_id, chat_run_id, _ = extract_trace_context(headers)
        source = str(headers.get(TRACE_SOURCE_HEADER, "ui")) if headers else "ui"
        inner_config = config
        stripped_headers = strip_trace_headers(headers)
        if config is None:
            inner_config = LLMRequestConfig(extra_headers=stripped_headers) if stripped_headers else None
        elif stripped_headers != (headers or {}):
            inner_config = config.with_extra_headers(stripped_headers or None)
        record_id = uuid.uuid4().hex
        started = time.monotonic()
        # hotfix(#1132): b212 高并发下每次 LLM 调用向 llm_payloads 写两次事务，
        # 与 SessionIndex 共用 .sessions.db，加剧文件锁竞争和 fdatasync 刷盘，
        # 暂停写入（wrapper 保留以继续剥离 trace headers，读取路由不受影响）。
        should_log = False
        if should_log:
            model = (config.model if config is not None else None) or self._inner.default_model
            logged_messages = self._inner.prepare_history(messages, config=inner_config)
            record = PayloadRecord(
                id=record_id,
                session_id=session_id,
                chat_run_id=chat_run_id or None,
                model=model,
                request_body={
                    "model": model,
                    "messages": logged_messages,
                    "tools": tools or [],
                },
                started_at=datetime.now(timezone.utc).isoformat(),
                source=source,
            )
            try:
                await self._store.enqueue(record)
            except Exception:
                logger.warning("payload log enqueue failed", exc_info=True)

        try:
            response = await self._inner.complete(
                messages,
                tools=tools,
                config=inner_config,
                on_delta=on_delta,
                on_reasoning_delta=on_reasoning_delta,
                on_tool_call_created=on_tool_call_created,
            )
        except Exception as exc:
            if should_log:
                await self._record_response(
                    session_id,
                    record_id,
                    None,
                    int((time.monotonic() - started) * 1000),
                    str(exc),
                )
            raise

        if should_log:
            usage_dict = response.get("_usage") if isinstance(response.get("_usage"), dict) else None
            summary = PayloadResponseSummary(
                finish_reason=response.get("_finish_reason"),
                usage=usage_dict,
                content_len=len(str(response.get("content") or "")),
                cached_tokens=_extract_cached_tokens(usage_dict),
            )
            await self._record_response(
                session_id,
                record_id,
                summary,
                int((time.monotonic() - started) * 1000),
                None,
            )
        return response

    async def _record_response(
        self,
        session_id: str,
        record_id: str,
        summary: PayloadResponseSummary | None,
        duration_ms: int,
        error: str | None,
    ) -> None:
        try:
            await self._store.enqueue_response(
                session_id,
                record_id,
                summary,
                duration_ms,
                error,
            )
        except Exception:
            logger.warning("payload log response enqueue failed", exc_info=True)
