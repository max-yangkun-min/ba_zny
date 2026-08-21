"""LLM request hooks used by chat orchestration."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
import logging
from typing import Any

from blade_agent.core.events import EventHandler
from blade_agent.core.hooks import (
    LlmRequestHookInput,
    LlmRequestHookOutput,
    copy_messages,
)

from ..sessions.compaction import CompactionSkipped
from ..prompting.context_projector import (
    ContextProjection,
    ContextProjector,
    with_persisted_entry_ids,
)
from ..prompting.types import AssembledPrompt
from ..projections._context import emit_context_entry
from .chat_compaction import _bind_event_handler

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class _LoopEventHandler:
    """Forward worker-thread events onto the chat event loop."""

    loop: asyncio.AbstractEventLoop
    target: EventHandler

    def on_event(self, event: Any) -> None:
        self.loop.call_soon_threadsafe(self.target.on_event, event)


@dataclass(slots=True)
class CompressLlmRequestHook:
    compactor: Any
    session_id: str
    history_store: Any
    context_builder: Any
    current_branch_tip_ref: list[str | None]
    current_turn_start_entry_id: str | None

    async def prepare_llm_request(
        self,
        request: LlmRequestHookInput,
    ) -> LlmRequestHookOutput | None:
        branch_tip = latest_branch_tip(self.history_store, self.current_branch_tip_ref[0])
        self.current_branch_tip_ref[0] = branch_tip

        archive_large_tool_results = getattr(self.compactor, "archive_large_tool_results", None)
        if not callable(archive_large_tool_results):
            return None
        # 本 hook 每次 LLM 往返都会跑一次（工具密集的一轮可能触发几十次），
        # 这里的 context 构建/归档判断/token 计数全部是同步 CPU 工作，必须
        # 丢线程池执行，否则一个 session 的多轮工具调用会连续卡住事件循环。
        context_entries = await asyncio.to_thread(
            self.context_builder.build_llm_context_entries, branch_tip=branch_tip
        )
        current_turn_entries = entries_since(context_entries, self.current_turn_start_entry_id)
        if not current_turn_entries:
            return None
        try:
            event_handler = request.context._event_handler
            if event_handler is not None:
                event_handler = _LoopEventHandler(asyncio.get_running_loop(), event_handler)
            _bind_event_handler(self.compactor, event_handler)
            result = await asyncio.to_thread(
                archive_large_tool_results,
                session_id=self.session_id,
                branch_tip=branch_tip,
                context_entries=current_turn_entries,
                trigger="auto",
            )
        except CompactionSkipped:
            return None
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception(
                "LLM request hook failed for session %s",
                self.session_id,
            )
            return None
        if result is None:
            return None
        self.current_branch_tip_ref[0] = result.new_branch_tip
        prepared_history = await asyncio.to_thread(
            self.context_builder.build_llm_context, branch_tip=result.new_branch_tip
        )
        system_messages = [
            message for message in request.messages if message.get("role") == "system"
        ]
        return LlmRequestHookOutput(
            messages=[
                *copy_messages(system_messages),
                *copy_messages(prepared_history),
            ],
        )


@dataclass(slots=True)
class ContextProjectionLlmRequestHook:
    """Project refreshed Context after compaction and closed tool results."""

    session_id: str
    history_store: Any
    context_builder: Any
    projector: ContextProjector
    current_branch_tip_ref: list[str | None]
    assemble: Callable[[], Awaitable[AssembledPrompt]]
    on_assembly: Callable[[AssembledPrompt], None] | None = None
    on_projection: Callable[[ContextProjection], None] | None = None

    async def prepare_llm_request(
        self,
        request: LlmRequestHookInput,
    ) -> LlmRequestHookOutput | None:
        return await self.rehydrate_messages(
            request.messages,
            event_handler=getattr(request.context, "_event_handler", None),
        )

    async def rehydrate_messages(
        self,
        messages: list[dict[str, Any]],
        *,
        event_handler: Any = None,
        force_rebuild: bool = False,
    ) -> LlmRequestHookOutput | None:
        """Re-run only Context projection after a forced provider retry."""
        branch_tip = latest_branch_tip(
            self.history_store,
            self.current_branch_tip_ref[0],
        )
        self.current_branch_tip_ref[0] = branch_tip
        assembly = await self.assemble()
        if self.on_assembly is not None:
            self.on_assembly(assembly)
        projection = await asyncio.to_thread(
            self.projector.project,
            session_id=self.session_id,
            context_builder=self.context_builder,
            expected=assembly.contexts,
            branch_tip=branch_tip,
        )
        if not projection.history_entries and not force_rebuild:
            if self.on_projection is not None:
                self.on_projection(projection)
            return None

        current_tip = branch_tip
        persisted_context_ids: dict[str, str] = {}
        for entry in projection.history_entries:
            entry_id = self.history_store.append(entry, branch_tip=current_tip)
            current_tip = entry_id
            contribution_name = entry.get("data", {}).get("contribution_name")
            if isinstance(contribution_name, str):
                persisted_context_ids[contribution_name] = entry_id
            emit_context_entry(
                event_handler,
                session_id=self.session_id,
                entry_id=entry_id,
                entry=entry,
            )
        projection = with_persisted_entry_ids(projection, persisted_context_ids)
        if self.on_projection is not None:
            self.on_projection(projection)
        self.current_branch_tip_ref[0] = current_tip
        prepared_history = await asyncio.to_thread(
            self.context_builder.build_llm_context,
            branch_tip=current_tip,
        )
        system_messages = [
            message for message in messages if message.get("role") == "system"
        ]
        return LlmRequestHookOutput(
            messages=[
                *copy_messages(system_messages),
                *copy_messages(prepared_history),
            ],
        )


def latest_branch_tip(history_store: Any, branch_tip: str | None) -> str | None:
    if isinstance(branch_tip, str) and branch_tip:
        return branch_tip
    active_branch = getattr(history_store, "active_branch", None)
    if isinstance(active_branch, str) and active_branch:
        return active_branch
    return branch_tip


def entries_since(
    entries: list[dict[str, Any]],
    start_entry_id: str | None,
) -> list[dict[str, Any]]:
    if start_entry_id is None:
        return []
    for index, entry in enumerate(entries):
        if entry.get("id") == start_entry_id:
            return entries[index:]
    return []


async def compact_history_before_turn(
    *,
    compactor: Any,
    session_id: str,
    branch_tip: str | None,
    history_store: Any,
    context_builder: Any,
    event_handler: EventHandler | None,
) -> str | None:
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
        _bind_event_handler(compactor, event_handler)
        result = await compactor.run(
            session_id=session_id,
            branch_tip=branch_tip,
            cancel_event=asyncio.Event(),
            trigger="auto",
        )
    except CompactionSkipped:
        return None
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.exception(
            "failed to compact history before chat turn for session %s",
            session_id,
        )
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
