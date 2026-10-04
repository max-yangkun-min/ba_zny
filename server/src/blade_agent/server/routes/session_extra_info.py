"""Session extra info routes.

These routes remain available to the legacy cluster-mode workers, which still
run the Python server directly.  The standard runtime routes matching these
paths are intercepted by nginx and served by the Go handler.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from blade_agent.host.sessions.access import is_owner_or_shared, is_session_owner
from blade_agent.host.sessions import SessionInfo
from blade_agent.host.sessions._index_models import SessionExtraInfo
from blade_agent.server.deps import get_current_user_id, get_engine

router = APIRouter(prefix="/api/sessions", tags=["sessions"])


def _get_session_or_404(session_id: str) -> SessionInfo:
    session = get_engine().get_session(session_id)
    if session is None:
        raise HTTPException(404, "Session not found")
    return session


def _get_owned_session(session_id: str, user_id: str) -> SessionInfo:
    session = _get_session_or_404(session_id)
    if not is_session_owner(session.user_id, user_id):
        raise HTTPException(403, "Access denied")
    return session


def _get_readable_session(session_id: str, user_id: str) -> SessionInfo:
    session = _get_session_or_404(session_id)
    if is_owner_or_shared(session.user_id, session.shared, user_id):
        return session
    raise HTTPException(403, "Access denied")


def _extra_info_to_dict(
    info: SessionExtraInfo | None, session_id: str
) -> dict[str, Any]:
    if info is None:
        return {"session_id": session_id, "extra": None}
    return {
        "session_id": info.session_id,
        "extra": info.extra,
        "created_at": info.created_at.isoformat(),
        "updated_at": info.updated_at.isoformat(),
    }


@router.post("/{session_id}/upset_extra_info")
def upset_session_extra_info(
    session_id: str,
    body: dict[str, Any],
    user_id: str = Depends(get_current_user_id),
):
    _get_owned_session(session_id, user_id)
    extra = body.get("extra") if set(body) == {"extra"} else body
    if not isinstance(extra, dict):
        raise HTTPException(422, "extra must be a JSON object")
    info = get_engine().session_manager.index.upsert_extra_info(session_id, extra)
    return _extra_info_to_dict(info, session_id)


@router.get("/extra_info/by_task/{task_id}")
def get_session_extra_info_by_task(
    task_id: str,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    for info in engine.session_manager.index.find_extra_info_by_task_id(task_id):
        session = engine.get_session(info.session_id)
        if session is not None and (is_owner_or_shared(session.user_id, session.shared, user_id)):
            return _extra_info_to_dict(info, info.session_id)
    return {"session_id": None, "extra": None}


@router.get("/{session_id}/extra_info")
def get_session_extra_info(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    _get_readable_session(session_id, user_id)
    info = get_engine().session_manager.index.get_extra_info(session_id)
    return _extra_info_to_dict(info, session_id)
