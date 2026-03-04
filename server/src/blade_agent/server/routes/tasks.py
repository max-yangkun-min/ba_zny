"""Task routes."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from blade_agent.server.deps import get_current_user_id, get_engine

router = APIRouter(prefix="/api/sessions", tags=["tasks"])


@router.get("/{session_id}/tasks")
def get_tasks(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    return engine.get_tasks(session_id)
