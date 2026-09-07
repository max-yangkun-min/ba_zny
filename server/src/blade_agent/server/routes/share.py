"""Public read-only session sharing routes."""

from __future__ import annotations

import os
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server.deps import get_current_user_id, get_engine
from blade_agent.server.routes.sessions_helpers import _get_owned_session, _get_session_turns


def is_public_sharing_enabled() -> bool:
    return os.environ.get("BLADE_PUBLIC_SHARING", "").lower() == "true"


router = APIRouter(tags=["share"])


class CreateShareRequest(BaseModel):
    ttl_seconds: int | None = Field(default=None, ge=1)


@router.post("/api/sessions/{session_id}/share")
def create_share(
    session_id: str,
    body: CreateShareRequest | None = None,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    token = engine.session_manager.index.create_share(
        session_id,
        user_id,
        ttl_seconds=body.ttl_seconds if body is not None else None,
    )
    share = engine.session_manager.index.get_share(token)
    return {
        "token": token,
        "url": f"/share/{token}",
        "expires_at": (
            share.expires_at.isoformat()
            if share is not None and share.expires_at is not None
            else None
        ),
    }


@router.delete("/api/sessions/{session_id}/share/{token}")
def revoke_share(
    session_id: str,
    token: str,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    if not engine.session_manager.index.revoke_share(token, session_id=session_id):
        raise HTTPException(404, "Share link not found")
    return {"revoked": True}


@router.get("/api/share/{token}")
def get_shared_session(token: str):
    engine = get_engine()
    share = engine.session_manager.index.get_share(token)
    if share is None:
        raise HTTPException(404, "Share link not found")
    if share.revoked or (
        share.expires_at is not None and share.expires_at < datetime.now(timezone.utc)
    ):
        raise HTTPException(410, "Share link expired")
    session_id = engine.session_manager.index.resolve_share(token)
    if session_id is None or engine.get_session(session_id) is None:
        raise HTTPException(410, "Share link expired")
    return _get_session_turns(engine, session_id, include_context_content=False)
