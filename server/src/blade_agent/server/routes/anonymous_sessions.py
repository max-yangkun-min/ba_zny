"""Authenticated creator management; link visitors never get deletion rights."""

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from blade_agent.host.sessions.anonymous import AnonymousSessionStore, OWNER_PREFIX
from blade_agent.host._async_io import run_async_cancellation_safe
from .sessions import delete_session_owned
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_engine

router = APIRouter(prefix="/api/anonymous-sessions", tags=["sessions"])


@router.get("")
async def list_anonymous_sessions(auth: AuthenticatedUser = Depends(get_current_auth)):
    engine = get_engine()
    return await asyncio.to_thread(
        lambda: AnonymousSessionStore(engine._workspace / ".sessions.db").list_for_creator(auth.user_id)
    )


@router.delete("/{session_id}")
async def delete_anonymous_session(session_id: str, auth: AuthenticatedUser = Depends(get_current_auth)):
    engine = get_engine()
    creator = await asyncio.to_thread(
        lambda: AnonymousSessionStore(engine._workspace / ".sessions.db").creator(session_id)
    )
    if creator != auth.user_id:
        raise HTTPException(404, "匿名会话不存在")
    try:
        result = await run_async_cancellation_safe(delete_session_owned(
            session_id, user_id=OWNER_PREFIX + session_id, delete_workspace=False,
        ))
    except RuntimeError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"deleted": result["deleted"]}
