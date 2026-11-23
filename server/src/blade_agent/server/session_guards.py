"""Session creation limits and runaway-session reclamation."""

from __future__ import annotations

import asyncio

from datetime import datetime, timedelta, timezone
import logging
from typing import Any

from blade_agent.host.worker_roles import is_daemon_worker, is_multi_worker

log = logging.getLogger(__name__)

MAX_PARENT_DEPTH = 3
CHAT_IDLE_TIMEOUT = timedelta(hours=2)


def _utc(value: datetime) -> datetime:
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


def session_depth(index: Any, session_id: str | None) -> int:
    """Return recorded parent-chain depth, treating missing metadata as root."""
    depth = 0
    seen: set[str] = set()
    current = session_id
    while current and current not in seen and depth <= MAX_PARENT_DEPTH + 1:
        seen.add(current)
        info = index.get_extra_info(current)
        extra = info.extra if info is not None else {}
        parent = extra.get("parent_session_id") if isinstance(extra, dict) else None
        if not isinstance(parent, str) or not parent:
            break
        depth += 1
        current = parent
    return depth


def validate_creation_limits(
    engine: Any,
    user_id: str,
    *,
    parent_session_id: str | None,
) -> int:
    """Validate sandbox parent ownership/depth; execution quota belongs to Engine."""
    index = getattr(getattr(engine, "session_manager", None), "index", None)
    if index is None:
        return 0
    if parent_session_id:
        parent = index.get(parent_session_id)
        if parent is None or parent.user_id != user_id:
            raise ValueError("父会话不存在或不属于当前用户")
        depth = session_depth(index, parent_session_id) + 1
        if depth > MAX_PARENT_DEPTH:
            raise ValueError("会话链深度已超过 3 层，请从当前会话继续操作")
        return depth
    return 0


def guard_session_creation(engine: Any, user_id: str, body: Any) -> int:
    try:
        return validate_creation_limits(
            engine,
            user_id,
            parent_session_id=body.parent_session_id,
        )
    except ValueError as exc:
        from fastapi import HTTPException

        raise HTTPException(409, str(exc)) from exc


def record_sandbox_session(engine: Any, session_id: str, parent_session_id: str | None, depth: int) -> None:
    index = getattr(getattr(engine, "session_manager", None), "index", None)
    if index is None or not callable(getattr(index, "upsert_extra_info", None)):
        return
    existing = index.get_extra_info(session_id)
    extra = dict(existing.extra) if existing is not None else {}
    extra.update({"created_by": "sandbox", "session_depth": depth})
    if parent_session_id:
        extra["parent_session_id"] = parent_session_id
    index.upsert_extra_info(session_id, extra)


def append_reaper_message(engine: Any, session_id: str, reason: str) -> None:
    store = engine.session_manager.history_store(session_id)
    store.append({
        "kind": "message",
        "message": {"role": "system", "content": f"该会话已被系统停止：{reason}"},
    })


async def reap_runaway_sessions(engine: Any, *, now: datetime | None = None) -> int:
    """Stop stale sandbox chats and over-deep child chains."""
    current = now or datetime.now(timezone.utc)
    index = getattr(getattr(engine, "session_manager", None), "index", None)
    if index is None:
        return 0

    def find_targets() -> dict[str, str]:
        list_running = getattr(index, "list_running_for_reaper", None)
        if callable(list_running):
            running = list_running()
        else:
            running = [
                (item.id, item.updated_at)
                for item in index.list(include_scheduled=True)
                if getattr(item.status, "value", item.status) == "running"
            ]
        targets: dict[str, str] = {}
        for session_id, updated_at in running:
            if _utc(current) - _utc(updated_at) >= CHAT_IDLE_TIMEOUT:
                targets[session_id] = "运行时间超过 2 小时且长时间无交互"
            if session_depth(index, session_id) > MAX_PARENT_DEPTH:
                targets[session_id] = "会话链深度超过 3 层"
        return targets

    targets = await asyncio.to_thread(find_targets)
    reaped = 0
    for session_id, reason in targets.items():
        try:
            state = await engine.runner.state(session_id)
            if not state.running or state.ticket is None:
                continue
            await engine.runner.stop(state.ticket)
            await engine.runner.observe_end(state.ticket)
            await asyncio.to_thread(append_reaper_message, engine, session_id, reason)
            reaped += 1
            log.warning("session reaped: session=%s reason=%s", session_id, reason)
        except Exception:
            log.exception("failed to reap session %s", session_id)
    return reaped


async def reap_runaway_sessions_loop(engine: Any) -> None:
    """Keep ordinary session reclamation independent of application schedulers."""
    if is_multi_worker() and not is_daemon_worker():
        return
    while True:
        try:
            await reap_runaway_sessions(engine)
        except Exception:
            log.exception("session reclamation failed")
        await asyncio.sleep(60)
