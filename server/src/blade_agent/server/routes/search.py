"""Owned conversation and workspace filename search."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from starlette.concurrency import run_in_threadpool

from blade_agent.host.sessions.search_index import SearchItem

from ..auth import AuthenticatedUser
from ..deps import get_current_auth, get_search_index_runtime
from .sessions import _session_to_dict

router = APIRouter(prefix="/api", tags=["search"])


@router.get("/search")
async def search_owned_content(
    q: str = Query(..., min_length=2, max_length=200),
    limit: int = Query(50, ge=1, le=100),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    runtime = get_search_index_runtime()
    try:
        result = await run_in_threadpool(
            runtime.index.search,
            user_id=auth.user_id,
            q=q,
            limit=limit,
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc

    def serialize(item: SearchItem) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "type": item.type,
            "session": _session_to_dict(item.session, auth.user_id),
            "snippet": item.snippet,
            "matched": item.matched,
        }
        if item.type == "file":
            payload.update({"path": item.path, "name": item.name})
        return payload

    return {
        "items": [serialize(item) for item in result.items],
        "truncated": result.truncated,
        "indexing": await run_in_threadpool(
            runtime.indexing_for_user,
            auth.user_id,
        ),
    }
