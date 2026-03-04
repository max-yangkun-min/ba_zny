"""Session routes: CRUD + checkpoints + rewind."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.server.deps import get_current_user_id, get_engine

router = APIRouter(prefix="/api/sessions", tags=["sessions"])


class CreateSessionRequest(BaseModel):
    intent: str = ""


class RewindRequest(BaseModel):
    checkpoint_id: str


@router.get("")
def list_sessions(user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    sessions = engine.list_sessions(user_id=user_id)
    return [s.model_dump(mode="json") for s in sessions]


@router.post("")
def create_session(body: CreateSessionRequest, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session_id = engine.create_session(body.intent, user_id=user_id)
    return {"session_id": session_id}


@router.get("/{session_id}")
def get_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    return session.model_dump(mode="json")


@router.get("/{session_id}/messages")
def get_session_messages(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    return engine.get_messages(session_id)


@router.get("/{session_id}/checkpoints")
def list_checkpoints(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    return engine.list_checkpoints(session_id)


@router.post("/{session_id}/rewind")
async def rewind(
    session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    return await engine.rewind(session_id, body.checkpoint_id)
