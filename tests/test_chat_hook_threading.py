from __future__ import annotations

import asyncio
import threading
from typing import Any

import pytest

from blade_agent.core.events import Event, EventHandler, emit
from blade_agent.core.hooks import HookContext, LlmRequestHookInput
from blade_agent.host.orchestrator.chat_hooks import (
    CompressLlmRequestHook,
    _has_compaction_after_turn_start,
)


class _RecordingHandler(EventHandler):
    def __init__(self) -> None:
        self.events: list[Event] = []
        self.thread_ids: list[int] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)
        self.thread_ids.append(threading.get_ident())


def test_compaction_guard_detects_compaction_after_current_turn_start() -> None:
    entries = [
        {"id": "user-1", "kind": "message"},
        {"id": "cmp-1", "kind": "compaction"},
    ]
    assert _has_compaction_after_turn_start(entries, "user-1")
    assert not _has_compaction_after_turn_start(entries, "missing")


@pytest.mark.asyncio
async def test_compression_scan_runs_off_loop_and_forwards_events_to_loop() -> None:
    main_thread = threading.get_ident()
    archive_threads: list[int] = []
    handler = _RecordingHandler()

    class HistoryStore:
        active_branch = "tip"

    class ContextBuilder:
        def build_llm_context_entries(self, *, branch_tip: str) -> list[dict[str, Any]]:
            assert branch_tip == "tip"
            return [{"id": "start"}]

    class Compactor:
        _event_handler: EventHandler | None = None

        def archive_large_tool_results(self, **_kwargs: Any) -> None:
            archive_threads.append(threading.get_ident())
            emit(self._event_handler, "compaction:progress", "session-1", progress=1)

    hook = CompressLlmRequestHook(
        compactor=Compactor(),
        session_id="session-1",
        history_store=HistoryStore(),
        context_builder=ContextBuilder(),
        current_branch_tip_ref=["tip"],
        current_turn_start_entry_id="start",
    )
    context = HookContext(
        history=[], session_id="session-1", cwd=".", _event_handler=handler
    )

    result = await hook.prepare_llm_request(
        LlmRequestHookInput(messages=[], turn_index=1, context=context)
    )
    await asyncio.sleep(0)

    assert result is None
    assert archive_threads and archive_threads[0] != main_thread
    assert [event.type for event in handler.events] == ["compaction:progress"]
    assert handler.thread_ids == [main_thread]
