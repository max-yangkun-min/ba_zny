"""Retry helpers for chat orchestration."""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Any

from ..llm import ContextLengthExceeded
from .chat_compaction import run_forced_retry_compaction
from .chat_hooks import latest_branch_tip
from .chat_messages import replace_current_user_content

logger = logging.getLogger(__name__)


async def run_agent_with_compaction_retry(
    *,
    call_agent_loop: Callable[[list[dict[str, Any]]], Awaitable[Any]],
    llm_history: list[dict[str, Any]],
    runtime_user_message: dict[str, Any] | None,
    history_store: Any,
    current_branch_tip_ref: list[str | None],
    compactor: Any | None,
    session_id: str,
    event_handler: Any,
    context_builder: Any,
) -> Any:
    """Retry one agent run after forced compaction on context overflow."""

    try:
        return await call_agent_loop(
            [*llm_history, runtime_user_message]
            if runtime_user_message is not None
            else list(llm_history)
        )
    except ContextLengthExceeded as exc:
        try:
            retry_branch_tip_input = latest_branch_tip(
                history_store,
                current_branch_tip_ref[0],
            )
            retry_branch_tip = await run_forced_retry_compaction(
                compactor=compactor,
                session_id=session_id,
                branch_tip=retry_branch_tip_input,
                event_handler=event_handler,
            )
        except Exception:
            logger.exception(
                "forced retry compaction failed for session %s",
                session_id,
            )
            raise
        if retry_branch_tip is None:
            raise RuntimeError("当前对话超出模型上下文限制，请开启新会话") from exc
        current_branch_tip_ref[0] = retry_branch_tip
        try:
            retry_history = context_builder.build_llm_context(
                branch_tip=retry_branch_tip
            )
            retry_history = replace_current_user_content(
                retry_history,
                runtime_user_message=runtime_user_message,
            )
            return await call_agent_loop(retry_history)
        except ContextLengthExceeded as retry_exc:
            raise RuntimeError(
                "上下文整理后仍超出模型限制，请开启新会话"
            ) from retry_exc
