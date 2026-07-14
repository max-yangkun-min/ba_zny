"""LLM request hooks used by chat orchestration."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from pathlib import Path
import logging
from typing import Any

import sqlalchemy as sa

from blade_agent.core.events import EventHandler
from blade_agent.core.hooks import (
    LlmRequestHookInput,
    LlmRequestHookOutput,
    copy_messages,
)

from .. import db
from ..db_models import SandboxPortChangeNotification, SandboxPortPoolRow
from ..sessions.compaction import CompactionSkipped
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
        import json

        host_id = db.get_host_id()
        with db.get_sessionmaker(self.db_path)() as s:
            row = s.execute(
                sa.select(SandboxPortChangeNotification.old_ports).where(
                    SandboxPortChangeNotification.host_id == host_id,
                    SandboxPortChangeNotification.session_id == self.session_id,
                )
            ).first()
            if row is None:
                return None, []
            old_ports: list[int] = json.loads(row[0])
            new_ports = [
                int(r[0])
                for r in s.execute(
                    sa.select(SandboxPortPoolRow.host_port)
                    .where(
                        SandboxPortPoolRow.host_id == host_id,
                        SandboxPortPoolRow.session_id == self.session_id,
                    )
                    .order_by(SandboxPortPoolRow.host_port)
                ).all()
            ]
            if new_ports:
                s.execute(
                    sa.delete(SandboxPortChangeNotification).where(
                        SandboxPortChangeNotification.host_id == host_id,
                        SandboxPortChangeNotification.session_id == self.session_id,
                    )
                )
                s.commit()
            return old_ports, new_ports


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
