from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, Query

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_engine

from ..admin_dashboard.overview import collect_overview
from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/dashboard", tags=["admin-dashboard"])


def _sessionmaker() -> Any:
    return get_engine().session_manager.index._sessionmaker


@router.get("/summary")
def overview(
    range: str = Query("7d", pattern="^(today|7d|30d)$"),
    _: AuthenticatedUser = Depends(_require_admin),
) -> dict[str, Any]:
    generated_at = datetime.now(timezone.utc)
    data, unavailable = collect_overview(_sessionmaker(), range)
    return {
        "generated_at": generated_at.isoformat(),
        "tz": "Asia/Shanghai",
        "data_delay_s": 0,
        "cache": {"hit": False, "age_s": 0},
        "degraded": bool(unavailable),
        "unavailable": unavailable,
        "data": data,
        "definitions": {
            "sessions_total": "数据库中已有的会话总数",
            "sessions_created": "created_at 落在所选时间范围内的会话数",
            "sessions_created_today": "created_at 落在 Asia/Shanghai 今日内的会话数",
            "sessions_active": "当前 status 为 created 或 running 的会话数",
            "sessions_completed": "所选时间范围内 updated_at 对应 status 为 completed 的会话数",
            "sessions_failed": "所选时间范围内 updated_at 对应 status 为 failed 的会话数",
            "sessions_interrupted": "所选时间范围内 updated_at 对应 status 为 interrupted 的会话数",
            "active_users": "所选时间范围内至少完成一次 LLM 调用的去重用户数",
            "llm_error_rate": "error 非空的 LLM 调用数除以全部 LLM 调用数；无调用时为 null",
        },
    }
