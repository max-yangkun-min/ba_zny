"""REST API for LLM usage statistics."""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

from fastapi import APIRouter, Depends, Query

from blade_agent.host.sessions import PayloadLogStore

from ..deps import get_current_auth, get_payload_log_store, get_user_db
from ..auth import AuthenticatedUser, resolve_admin, UserDB
from fastapi import HTTPException

logger = logging.getLogger(__name__)

router = APIRouter(tags=["stats"])


@router.get("/api/stats/cache")
def get_cache_stats(
    start: str | None = Query(default=None, description="ISO 8601 start time"),
    end: str | None = Query(default=None, description="ISO 8601 end time"),
    interval: Literal["5m", "1h", "1d"] = Query(default="1h"),
    source: Literal["ui", "sdk", "all"] = Query(default="all"),
    auth: AuthenticatedUser = Depends(get_current_auth),
    user_db: UserDB = Depends(get_user_db),
    store: PayloadLogStore = Depends(get_payload_log_store),
) -> dict[str, Any]:
    if not resolve_admin(user_db, auth):
        raise HTTPException(status_code=403, detail="需要管理员权限")
    now = datetime.now(timezone.utc)
    if end is None:
        end_dt = now
    else:
        try:
            end_dt = datetime.fromisoformat(end)
            if end_dt.tzinfo is None:
                end_dt = end_dt.replace(tzinfo=timezone.utc)
        except ValueError:
            end_dt = now
    if start is None:
        start_dt = end_dt - timedelta(hours=24)
    else:
        try:
            start_dt = datetime.fromisoformat(start)
            if start_dt.tzinfo is None:
                start_dt = start_dt.replace(tzinfo=timezone.utc)
        except ValueError:
            start_dt = end_dt - timedelta(hours=24)
    try:
        return store.query_cache_stats(
            start=start_dt.isoformat(),
            end=end_dt.isoformat(),
            interval=interval,
            source=source,
            user_id=None,
        )
    except Exception:
        logger.warning("cache stats query failed", exc_info=True)
        return {
            "timeseries": [],
            "summary": {
                "total_requests": 0,
                "total_prompt_tokens": 0,
                "total_completion_tokens": 0,
                "total_cached_tokens": 0,
                "cache_hit_rate": None,
            },
        }
