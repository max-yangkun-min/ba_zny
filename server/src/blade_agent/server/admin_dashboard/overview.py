from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any

import sqlalchemy as sa

from blade_agent.host.db_models import LlmCallMetric, SessionRow

logger = logging.getLogger(__name__)

_LOCAL_TZ = timezone(timedelta(hours=8))
_RANGE_DAYS = {"today": 1, "7d": 7, "30d": 30}


def utc_now() -> datetime:
    """Return the clock value used by the aggregate (isolated for deterministic tests)."""

    return datetime.now(timezone.utc)


def range_start(range_name: str, now: datetime) -> datetime:
    if range_name == "today":
        local_now = now.astimezone(_LOCAL_TZ)
        return local_now.replace(hour=0, minute=0, second=0, microsecond=0).astimezone(
            timezone.utc
        )
    return now - timedelta(days=_RANGE_DAYS[range_name])


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _empty_data(range_name: str, start: datetime, now: datetime) -> dict[str, Any]:
    return {
        "range": range_name,
        "period": {"from": _iso(start), "to": _iso(now)},
        "sessions_total": None,
        "sessions_created": None,
        "sessions_created_today": None,
        "sessions_active": None,
        "sessions_completed": None,
        "sessions_failed": None,
        "sessions_interrupted": None,
        "llm_calls": None,
        "llm_errors": None,
        "llm_error_rate": None,
        "active_users": None,
    }


def _session_aggregate(
    sessionmaker: Any, *, start: str, end: str, today_start: str
) -> dict[str, Any]:
    """Read session counters in one aggregate query; never materialize session rows."""

    created_in_range = sa.case(
        (sa.and_(SessionRow.created_at >= start, SessionRow.created_at <= end), 1),
        else_=0,
    )
    created_today = sa.case(
        (
            sa.and_(SessionRow.created_at >= today_start, SessionRow.created_at <= end),
            1,
        ),
        else_=0,
    )
    active = sa.case((SessionRow.status.in_(("created", "running")), 1), else_=0)
    completed = sa.case(
        (
            sa.and_(
                SessionRow.status == "completed",
                SessionRow.updated_at >= start,
                SessionRow.updated_at <= end,
            ),
            1,
        ),
        else_=0,
    )
    failed = sa.case(
        (
            sa.and_(
                SessionRow.status == "failed",
                SessionRow.updated_at >= start,
                SessionRow.updated_at <= end,
            ),
            1,
        ),
        else_=0,
    )
    interrupted = sa.case(
        (
            sa.and_(
                SessionRow.status == "interrupted",
                SessionRow.updated_at >= start,
                SessionRow.updated_at <= end,
            ),
            1,
        ),
        else_=0,
    )
    statement = sa.select(
        sa.func.count(SessionRow.id),
        sa.func.sum(created_in_range),
        sa.func.sum(created_today),
        sa.func.sum(active),
        sa.func.sum(completed),
        sa.func.sum(failed),
        sa.func.sum(interrupted),
    )
    with sessionmaker() as session:
        row = session.execute(statement).one()
    values = [int(value or 0) for value in row]
    return {
        "sessions_total": values[0],
        "sessions_created": values[1],
        "sessions_created_today": values[2],
        "sessions_active": values[3],
        "sessions_completed": values[4],
        "sessions_failed": values[5],
        "sessions_interrupted": values[6],
    }


def _llm_aggregate(sessionmaker: Any, *, start: str, end: str) -> dict[str, Any]:
    """Aggregate calls and users in the period with one bounded join query."""

    statement = (
        sa.select(
            sa.func.count(LlmCallMetric.id),
            sa.func.sum(
                sa.case(
                    (
                        sa.and_(
                            LlmCallMetric.error.is_not(None),
                            LlmCallMetric.error != "",
                        ),
                        1,
                    ),
                    else_=0,
                )
            ),
            sa.func.count(sa.distinct(SessionRow.user_id)).filter(
                SessionRow.user_id.is_not(None)
            ),
        )
        .select_from(
            LlmCallMetric.__table__.join(
                SessionRow.__table__, LlmCallMetric.session_id == SessionRow.id
            )
        )
        .where(
            sa.and_(
                LlmCallMetric.finished_at >= start,
                LlmCallMetric.finished_at <= end,
            )
        )
    )
    with sessionmaker() as session:
        calls, errors, active_users = session.execute(statement).one()
    calls_i = int(calls or 0)
    errors_i = int(errors or 0)
    return {
        "llm_calls": calls_i,
        "llm_errors": errors_i,
        "llm_error_rate": errors_i / calls_i if calls_i else None,
        "active_users": int(active_users or 0),
    }


def collect_overview(
    sessionmaker: Any, range_name: str
) -> tuple[dict[str, Any], list[str]]:
    now = utc_now()
    start = range_start(range_name, now)
    today_start = range_start("today", now)
    data = _empty_data(range_name, start, now)
    unavailable: list[str] = []

    try:
        data.update(
            _session_aggregate(
                sessionmaker,
                start=_iso(start),
                end=_iso(now),
                today_start=_iso(today_start),
            )
        )
    except Exception:
        logger.exception("管理员总览会话聚合失败")
        unavailable.extend(
            [
                "sessions_total",
                "sessions_created",
                "sessions_created_today",
                "sessions_active",
                "sessions_completed",
                "sessions_failed",
                "sessions_interrupted",
            ]
        )

    try:
        data.update(_llm_aggregate(sessionmaker, start=_iso(start), end=_iso(now)))
    except Exception:
        logger.exception("管理员总览 LLM 聚合失败")
        unavailable.extend(
            ["llm_calls", "llm_errors", "llm_error_rate", "active_users"]
        )

    return data, unavailable
