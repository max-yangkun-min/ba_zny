"""LLM request hooks used by chat orchestration."""

from __future__ import annotations

import asyncio
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path
import logging
from typing import Any

from blade_agent.core.events import EventHandler
from blade_agent.core.hooks import (
    LlmRequestHookInput,
    LlmRequestHookOutput,
    copy_messages,
)

from ..sessions.compaction import CompactionSkipped
from .chat_compaction import _bind_event_handler

logger = logging.getLogger(__name__)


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
        context_entries = self.context_builder.build_llm_context_entries(branch_tip=branch_tip)
        current_turn_entries = entries_since(context_entries, self.current_turn_start_entry_id)
        if not current_turn_entries:
            return None
        try:
            _bind_event_handler(self.compactor, request.context._event_handler)
            result = archive_large_tool_results(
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
        prepared_history = self.context_builder.build_llm_context(
            branch_tip=result.new_branch_tip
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


def latest_branch_tip(history_store: Any, branch_tip: str | None) -> str | None:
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


@dataclass(slots=True)
class PortChangeNotificationHook:
    """端口变更时向智能体注入一次性 system reminder。"""

    session_id: str
    db_path: Path
    _consumed: bool = field(default=False, init=False)

    async def prepare_llm_request(
        self,
        request: LlmRequestHookInput,
    ) -> LlmRequestHookOutput | None:
        if self._consumed:
            return None
        try:
            old_ports, new_ports = self._check_notification()
        except Exception:
            logger.debug(
                "port change notification check failed for %s",
                self.session_id,
                exc_info=True,
            )
            return None
        if old_ports is None or not new_ports:
            return None
        self._consumed = True
        reminder = {
            "role": "user",
            "content": (
                f"[SYSTEM] 你的端口号已变更：旧端口 {old_ports} → 新端口 {new_ports}。"
                "请使用新端口号，旧端口已失效。"
            ),
        }
        return LlmRequestHookOutput(
            messages=[*copy_messages(request.messages), reminder],
        )

    def _check_notification(self) -> tuple[list[int] | None, list[int]]:
        conn = sqlite3.connect(str(self.db_path))
        try:
            row = conn.execute(
                "SELECT old_ports FROM sandbox_port_change_notifications WHERE session_id=?",
                (self.session_id,),
            ).fetchone()
            if row is None:
                return None, []
            import json
            old_ports: list[int] = json.loads(row[0])
            new_ports = [
                int(r[0])
                for r in conn.execute(
                    "SELECT host_port FROM sandbox_port_pool "
                    "WHERE session_id=? ORDER BY host_port",
                    (self.session_id,),
                ).fetchall()
            ]
            if new_ports:
                conn.execute(
                    "DELETE FROM sandbox_port_change_notifications WHERE session_id=?",
                    (self.session_id,),
                )
                conn.commit()
            return old_ports, new_ports
        finally:
            conn.close()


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
