"""Filesystem helpers for agent board project lifecycle."""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import Callable

from fastapi import HTTPException

logger = logging.getLogger(__name__)

ResolveDirPath = Callable[[str, Path], Path]
RESERVED_SESSION_ROOT_NAMES = {"users"}


def validate_linked_session_id(session_id: str) -> str:
    cleaned = session_id.strip()
    if not cleaned or "/" in cleaned or "\\" in cleaned or cleaned in {".", ".."}:
        raise HTTPException(400, "会话 ID 不合法")
    return cleaned


def is_reserved_stale_session_root(session_id: str) -> bool:
    return session_id in RESERVED_SESSION_ROOT_NAMES or session_id.startswith(".")


def validate_linked_sessions(project_id: int, store, engine, user_id: str) -> None:
    for linked_session in store.list_sessions(project_id):
        session_id = validate_linked_session_id(linked_session.session_id)
        session = engine.session_manager.index.get(session_id)
        if session is None and is_reserved_stale_session_root(session_id):
            raise HTTPException(400, "会话 ID 不合法")
        if session is not None and session.user_id != user_id:
            raise HTTPException(403, "关联会话不属于当前用户")


async def reject_board_task_session_deletion(store, session_id: str) -> None:
    """用户删除入口不得抹掉看板卡片当前的执行现场。"""
    if store is None:
        return
    linked_to_task = await asyncio.to_thread(
        store.is_board_task_execution_session, session_id
    )
    if linked_to_task:
        raise HTTPException(409, "该会话是看板卡片的执行现场，请在看板中处理卡片")


async def delete_linked_sessions(
    project_id: int,
    store,
    engine,
    user_id: str,
) -> None:
    sessions = await asyncio.to_thread(store.list_sessions, project_id)
    if not sessions:
        return
    for linked_session in sessions:
        session_id = validate_linked_session_id(linked_session.session_id)
        session = await asyncio.to_thread(engine.session_manager.index.get, session_id)
        if session is None:
            if is_reserved_stale_session_root(session_id):
                raise HTTPException(400, "会话 ID 不合法")
            session_root = engine.session_manager.session_root(session_id)
            if await asyncio.to_thread(session_root.exists):
                manager = engine.session_manager
                runtime_state = await asyncio.to_thread(manager.runtime_state_dir, session_id)
                await asyncio.to_thread(manager.purge_session_files, session_id, runtime_state)
            continue
        if session.user_id != user_id:
            raise HTTPException(403, "关联会话不属于当前用户")
        try:
            await engine.delete_session_async(session_id)
        except Exception as exc:
            logger.exception(
                "failed to cleanup linked agent board session runtime: %s",
                session_id,
            )
            raise HTTPException(500, "删除关联会话失败") from exc
