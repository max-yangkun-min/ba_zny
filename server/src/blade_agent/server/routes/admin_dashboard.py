from __future__ import annotations

from datetime import datetime, timezone
from time import monotonic
from typing import Any

from fastapi import APIRouter, Depends, Query

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_engine

from ..admin_dashboard.overview import collect_overview
from ..admin_dashboard.trends import METRICS, collect_trends
from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/dashboard", tags=["admin-dashboard"])
_TRENDS_CACHE: dict[tuple[str, str, tuple[str, ...]], tuple[float, dict[str, Any]]] = {}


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


@router.get("/trends")
def trends(
    range: str = Query("7d", pattern="^(7d|30d|90d)$"),
    bucket: str = Query("day", pattern="^(day|week|month)$"),
    metrics: str | None = Query(None),
    _: AuthenticatedUser = Depends(_require_admin),
) -> dict[str, Any]:
    selected: list[str] = [str(m) for m in METRICS] if metrics is None or not metrics.strip() else [m.strip() for m in metrics.split(",")]
    if not selected or any(m not in METRICS for m in selected) or len(set(selected)) != len(selected):
        from fastapi import HTTPException

        raise HTTPException(status_code=422, detail="metrics 必须是支持的逗号分隔指标")
    generated_at = datetime.now(timezone.utc)
    cache_key = (range, bucket, tuple(selected))
    cached = _TRENDS_CACHE.get(cache_key)
    cache_age = monotonic() - cached[0] if cached else None
    if cached and cache_age is not None and cache_age < 300:
        data = cached[1]
        cache_hit = True
    else:
        data = collect_trends(_sessionmaker(), range, bucket, selected)
        cache_hit = False
        cache_age = 0
        if not any("error" in item for item in data["series"]):
            _TRENDS_CACHE[cache_key] = (monotonic(), data)
    return {
        "generated_at": generated_at.isoformat(),
        "tz": "Asia/Shanghai",
        "cache": {"hit": cache_hit, "age_s": round(cache_age or 0)},
        "degraded": any("error" in item for item in data["series"]),
        "data": data,
    }
