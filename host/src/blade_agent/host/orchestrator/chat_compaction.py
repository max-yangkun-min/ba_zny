from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from blade_agent.core.events import Event, EventHandler, emit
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


class _TerminalEventTracker:
    def __init__(self, downstream: EventHandler) -> None:
        self.downstream = downstream
        self.started_id: str | None = None
        self.terminal: Event | None = None

    def on_event(self, event: Event) -> None:
        self.downstream.on_event(event)
        if event.type == "compaction:start":
            self.started_id = event.payload.get("compaction_id")
        if event.type in {"compaction:end", "compaction:error", "compaction:abort"}:
            self.terminal = event


def compaction_disabled_response() -> dict[str, str]:
    return {"status": "disabled", "message": _DISABLED_MESSAGE}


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
    should_run = await asyncio.to_thread(
        _should_run_compaction,
        compactor,
        history_store,
        context_builder,
        branch_tip,
    )
    if not should_run:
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
    except Exception:
        logger.exception("auto compaction failed during %s for session %s", phase, session_id)
        return None
    return result.new_branch_tip


def _should_run_compaction(
    compactor: Any,
    history_store: Any,
    context_builder: Any,
    branch_tip: str | None,
) -> bool:
    messages = context_builder.build_llm_context(branch_tip=branch_tip)
    history_entries = history_store.entries(branch_tip=branch_tip)
    return bool(compactor.should_run(messages, history_entries=history_entries))


async def run_manual_compaction(
    *,
    compactor_factory: Any,
    session_id: str,
    history_store: Any,
    running_tasks: dict[str, asyncio.Task[Any]],
    compaction_tasks: dict[str, CompactionTaskState],
    event_handler: Any = None,
    wait: bool = True,
) -> Any:
    if compactor_factory is None:
        return compaction_disabled_response()
    compactor = compactor_factory(session_id)
    terminal_handler = (
        _TerminalEventTracker(event_handler)
        if not wait and event_handler is not None
        else None
    )
    _bind_event_handler(compactor, terminal_handler or event_handler)
    if not getattr(compactor, "enabled", True):
        return compaction_disabled_response()
    if (chat_task := running_tasks.get(session_id)) is not None and not chat_task.done():
        raise ManualCompactionConflictError(_CHAT_RUNNING_MESSAGE)
    if (state := compaction_tasks.get(session_id)) is not None and not state.task.done():
        raise ManualCompactionConflictError(_COMPACTION_RUNNING_MESSAGE)

    cancel_event = asyncio.Event()
    async def _run() -> Any:
        async def _publish_failure(
            reason: str, *, compaction_id: str | None = None, emit_event: bool = True
        ) -> None:
            compaction_id = compaction_id or f"manual-{uuid4().hex}"
            try:
                await asyncio.to_thread(
                    _record_manual_failure,
                    history_store,
                    compaction_id,
                    reason,
                )
            except Exception:
                logger.exception("failed to record manual compaction failure for session %s", session_id)
            if emit_event:
                emit(
                    terminal_handler or event_handler,
                    "compaction:error",
                    session_id=session_id,
                    compaction_id=compaction_id,
                    reason=reason,
                    fallback_applied=False,
                )

        try:
            return await compactor.run(
                session_id=session_id,
                branch_tip=history_store.active_branch,
                cancel_event=cancel_event,
                trigger="manual",
            )
        except CompactionSkipped as exc:
            if wait:
                raise
            await _publish_failure(f"无需整理：{exc}")
            return {"status": "skipped", "message": f"无需整理：{exc}"}
        except asyncio.CancelledError:
            if not wait and terminal_handler is not None:
                terminal = terminal_handler.terminal
                if terminal is None or terminal.type == "compaction:abort":
                    compaction_id = (
                        terminal.payload.get("compaction_id") if terminal is not None else None
                    ) or terminal_handler.started_id or f"manual-{uuid4().hex}"
                    try:
                        await asyncio.to_thread(
                            _record_manual_abort, history_store, compaction_id
                        )
                    except Exception:
                        logger.exception(
                            "failed to record manual compaction cancellation for session %s",
                            session_id,
                        )
                    if terminal is None:
                        emit(
                            terminal_handler,
                            "compaction:abort",
                            session_id=session_id,
                            compaction_id=compaction_id,
                            reason="user_cancel",
                            trigger="manual",
                        )
            raise
        except Exception:
            if wait:
                raise
            if terminal_handler is not None:
                terminal = terminal_handler.terminal
                if terminal is not None and terminal.type == "compaction:error":
                    await _publish_failure(
                        terminal.payload.get("reason", "整理失败，请稍后重试"),
                        compaction_id=terminal.payload.get("compaction_id"),
                        emit_event=False,
                    )
                elif terminal is None:
                    await _publish_failure(
                        "整理失败，请稍后重试",
                        compaction_id=terminal_handler.started_id,
                    )
            logger.exception("manual compaction failed for session %s", session_id)
            raise

    task = asyncio.create_task(_run(), name=f"compact:{session_id}")
    state = CompactionTaskState(task=task, cancel_event=cancel_event)
    compaction_tasks[session_id] = state

    def _cleanup(completed: asyncio.Future[Any]) -> None:
        if compaction_tasks.get(session_id) is state:
            compaction_tasks.pop(session_id, None)
        if not completed.cancelled():
            error = completed.exception()
            if error is not None:
                logger.error(
                    "manual compaction failed for session %s",
                    session_id,
                    exc_info=(type(error), error, error.__traceback__),
                )

    task.add_done_callback(_cleanup)
    if not wait:
        return {"status": "accepted"}
    try:
        return await task
    finally:
        _cleanup(task)


def _record_manual_failure(history_store: Any, compaction_id: str, reason: str) -> None:
    """Persist one failure unless compaction already committed a valid result."""
    entry: dict[str, Any] = {
        "kind": "compaction",
        "loop_name": "root",
        "data": {
            "compaction_id": compaction_id,
            "trigger": "manual",
            "status": "failed",
            "failure_reason": reason,
        },
    }
    for prior in reversed(history_store.entries(materialize_external=False)):
        data = prior.get("data")
        if not isinstance(data, dict) or data.get("compaction_id") != compaction_id:
            continue
        if prior.get("kind") in {"compaction", "tool_result_archive"}:
            return
    history_store.append(entry, branch_tip=history_store.active_branch)


def _record_manual_abort(history_store: Any, compaction_id: str) -> None:
    history_store.append(
        {
            "kind": "compaction",
            "loop_name": "root",
            "data": {
                "compaction_id": compaction_id,
                "trigger": "manual",
                "status": "interrupted",
                "failure_reason": "user_cancel",
            },
        },
        branch_tip=history_store.active_branch,
    )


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
        raise
    return result.new_branch_tip


def _bind_event_handler(compactor: Any, event_handler: Any) -> None:
    if compactor is None or event_handler is None:
        return
    try:
        setattr(compactor, "_event_handler", event_handler)
    except Exception:
        logger.debug("failed to bind compaction event handler", exc_info=True)
