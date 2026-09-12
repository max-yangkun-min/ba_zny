"""Retry helpers for chat orchestration."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

from ..llm import ContextLengthExceeded
from .chat_compaction import run_forced_retry_compaction
from .chat_hooks import latest_branch_tip

class CompactionRetryLLMClient:
    """Retry only the provider call inside the current core turn.

    The core protocol remains unchanged: this is a forwarding host wrapper
    with the same ``complete``/``prepare_history``/``default_model`` surface.
    """

    def __init__(
        self,
        inner: Any,
        *,
        compactor: Any,
        session_id: str,
        history_store: Any,
        branch_tip_ref: list[str | None],
        event_handler: Any,
        rehydrate: Callable[[list[dict[str, Any]]], Awaitable[list[dict[str, Any]]]],
    ) -> None:
        self._inner = inner
        self._compactor = compactor
        self._session_id = session_id
        self._history_store = history_store
        self._branch_tip_ref = branch_tip_ref
        self._event_handler = event_handler
        self._rehydrate = rehydrate
        self._repaired_messages: list[dict[str, Any]] | None = None

    @property
    def default_model(self) -> str:
        return self._inner.default_model

    def prepare_history(self, messages: list[dict[str, Any]], *, config: Any = None) -> list[dict[str, Any]]:
        return self._inner.prepare_history(messages, config=config)

    async def complete(self, messages: list[dict[str, Any]], **kwargs: Any) -> dict[str, Any]:
        try:
            return await self._inner.complete(messages, **kwargs)
        except ContextLengthExceeded as exc:
            # 强制压缩发生在同一次逻辑模型请求中间。通知 core 把这段非
            # provider 区间从请求时长里扣除，同时保留请求起点（#2581 A1）。
            self._signal_timing_gap(kwargs, start=True)
            try:
                branch_tip = latest_branch_tip(self._history_store, self._branch_tip_ref[0])
                retry_branch_tip = await run_forced_retry_compaction(
                    compactor=self._compactor,
                    session_id=self._session_id,
                    branch_tip=branch_tip,
                    event_handler=self._event_handler,
                )
            finally:
                self._signal_timing_gap(kwargs, start=False)
            if retry_branch_tip is None:
                raise RuntimeError("当前对话超出模型上下文限制，请开启新会话") from exc
            self._branch_tip_ref[0] = retry_branch_tip
            retry_messages = await self._rehydrate(messages)
            self._repaired_messages = retry_messages
            try:
                return await self._inner.complete(retry_messages, **kwargs)
            except ContextLengthExceeded as retry_exc:
                raise RuntimeError("上下文整理后仍超出模型限制，请开启新会话") from retry_exc

    @staticmethod
    def _signal_timing_gap(kwargs: dict[str, Any], *, start: bool) -> None:
        on_delta = kwargs.get("on_delta")
        if not callable(on_delta):
            return
        on_delta({"_timing_gap_start": True} if start else {"_timing_gap_end": True})

    def take_repaired_messages(self) -> list[dict[str, Any]] | None:
        repaired = self._repaired_messages
        self._repaired_messages = None
        return repaired
