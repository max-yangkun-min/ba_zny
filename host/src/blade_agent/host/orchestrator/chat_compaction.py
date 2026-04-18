from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from typing import Any

from ..sessions.compaction import CompactionSkipped

logger = logging.getLogger(__name__)

_DISABLED_MESSAGE = "压缩已禁用（COMPACTION_RATIO=0）"
_CHAT_RUNNING_MESSAGE = "会话正在对话中，请等待结束后再整理"
_COMPACTION_RUNNING_MESSAGE = "已有压缩任务进行中"


class ManualCompactionConflictError(ValueError):
    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.status_code = 409


@dataclass(slots=True)
class CompactionTaskState:
    task: asyncio.Task[Any]
    cancel_event: asyncio.Event


def compaction_disabled_response() -> dict[str, str]:
    return {"status": "disabled", "message": _DISABLED_MESSAGE}


def rebuild_retry_history(
    history: list[dict[str, Any]],
    *,
    original_user_message: Any,
    runtime_user_message: dict[str, Any],
) -> list[dict[str, Any]]:
    if not history:
        return [dict(runtime_user_message)]

    rebuilt = [dict(message) for message in history]
    last_message = rebuilt[-1]
    if (
        isinstance(last_message, dict)
        and last_message.get("role") == "user"
        and last_message.get("content") == original_user_message
    ):
        rebuilt[-1] = dict(runtime_user_message)
        return rebuilt

    rebuilt.append(dict(runtime_user_message))
    return rebuilt


def cancel_compaction_task(
    session_id: str,
    compaction_tasks: dict[str, CompactionTaskState],
) -> bool:
    state = compaction_tasks.get(session_id)
    if state is None or state.task.done():
        return False
    state.cancel_event.set()
    state.task.cancel()
    return True


async def run_manual_compaction(
    *,
    compactor_factory: Any,
    session_id: str,
    history_store: Any,
    running_tasks: dict[str, asyncio.Task[Any]],
    compaction_tasks: dict[str, CompactionTaskState],
    event_handler: Any = None,
) -> Any:
    if compactor_factory is None:
        return compaction_disabled_response()
    compactor = compactor_factory(session_id)
    _bind_event_handler(compactor, event_handler)
    if not getattr(compactor, "enabled", True):
        return compaction_disabled_response()
    if (chat_task := running_tasks.get(session_id)) is not None and not chat_task.done():
        raise ManualCompactionConflictError(_CHAT_RUNNING_MESSAGE)
    if (state := compaction_tasks.get(session_id)) is not None and not state.task.done():
        raise ManualCompactionConflictError(_COMPACTION_RUNNING_MESSAGE)

    cancel_event = asyncio.Event()
    task = asyncio.create_task(
        compactor.run(
            session_id=session_id,
            branch_tip=history_store.active_branch,
            cancel_event=cancel_event,
            trigger="manual",
        ),
        name=f"compact:{session_id}",
    )
    state = CompactionTaskState(task=task, cancel_event=cancel_event)
    compaction_tasks[session_id] = state
    try:
        return await task
    finally:
        if compaction_tasks.get(session_id) is state:
            compaction_tasks.pop(session_id, None)


async def maybe_run_auto_compaction(
    *,
    compactor: Any | None,
    session_id: str,
    branch_tip: str | None,
    history_store: Any,
    context_builder: Any,
    phase: str,
    event_handler: Any = None,
) -> str | None:
    if compactor is None:
        return None
    _bind_event_handler(compactor, event_handler)
    messages = context_builder.build_llm_context(branch_tip=branch_tip)
    history_entries = history_store.entries(branch_tip=branch_tip)
    if not compactor.should_run(messages, history_entries=history_entries):
        return None
    try:
        result = await compactor.run(
            session_id=session_id,
            branch_tip=branch_tip,
            cancel_event=asyncio.Event(),
            trigger="auto",
        )
    except CompactionSkipped:
        return None
    except asyncio.CancelledError:
        return None
    except Exception:
        logger.exception("auto compaction failed during %s for session %s", phase, session_id)
        return None
    return result.new_branch_tip


async def run_forced_retry_compaction(
    *,
    compactor: Any | None,
    session_id: str,
    branch_tip: str | None,
    event_handler: Any = None,
) -> str | None:
    if compactor is None:
        return None
    _bind_event_handler(compactor, event_handler)
    try:
        result = await compactor.run(
            session_id=session_id,
            branch_tip=branch_tip,
            cancel_event=asyncio.Event(),
            trigger="forced_retry",
        )
    except CompactionSkipped:
        return None
    except asyncio.CancelledError:
        return None
    return result.new_branch_tip


def _bind_event_handler(compactor: Any, event_handler: Any) -> None:
    if compactor is None or event_handler is None:
        return
    try:
        setattr(compactor, "_event_handler", event_handler)
    except Exception:
        logger.debug("failed to bind compaction event handler", exc_info=True)
