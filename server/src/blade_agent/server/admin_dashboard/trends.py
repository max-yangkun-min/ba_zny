from __future__ import annotations

from datetime import datetime, timedelta, timezone
from math import ceil
import logging
import random
from typing import Any

import sqlalchemy as sa

from blade_agent.host.db_models import LlmCallMetric, SessionRow

logger = logging.getLogger(__name__)

LOCAL_TZ = timezone(timedelta(hours=8))
RANGES = {"7d": 7, "30d": 30, "90d": 90}
METRICS = (
    "active_users",
    "sessions_created",
    "sessions_outcome",
    "llm_calls",
    "llm_errors",
    "llm_latency",
)
LLM_METRICS = {"active_users", "llm_calls", "llm_errors", "llm_latency"}


def _dialect_name(sessionmaker: Any) -> str:
    bind = getattr(sessionmaker, "kw", {}).get("bind")
    if bind is not None:
        return getattr(getattr(bind, "dialect", None), "name", "sqlite")
    with sessionmaker() as db:
        return getattr(getattr(db.bind, "dialect", None), "name", "sqlite")


def _bucket_expression(column: Any, bucket: str, dialect: str = "sqlite") -> Any:
    if dialect == "postgresql":
        local = sa.func.timezone("Asia/Shanghai", sa.cast(column, sa.TIMESTAMP(timezone=True)))
        if bucket == "day":
            return sa.cast(local, sa.Date)
        if bucket == "month":
            return sa.func.to_char(local, "YYYY-MM")
        return sa.cast(sa.func.date_trunc("week", local), sa.Date)
    local = sa.func.datetime(column, "+8 hours")
    if bucket == "day":
        return sa.func.date(local)
    if bucket == "month":
        return sa.func.strftime("%Y-%m", local)
    # Monday of the local week avoids the `%Y-W00` cross-year split.
    weekday = sa.cast(sa.func.strftime("%w", local), sa.Integer)
    monday_offset = (weekday + 6) % 7
    return sa.func.date(local, "-" + sa.cast(monday_offset, sa.Text) + " days")


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _point(metric: str, key: str, value: Any) -> dict[str, Any]:
    return {"t": str(key), "v": int(value or 0)}


def _aggregate_counts(sessionmaker: Any, metric: str, start: str, end: str, bucket: str) -> list[dict[str, Any]]:
    dialect_name = _dialect_name(sessionmaker)
    if metric == "sessions_created":
        column = SessionRow.created_at
        bucket_expr = _bucket_expression(column, bucket, dialect_name)
        statement = sa.select(bucket_expr, sa.func.count(SessionRow.id)).where(
            sa.and_(column >= start, column <= end)
        ).group_by(bucket_expr).order_by(bucket_expr)
        with sessionmaker() as db:
            rows = db.execute(statement).all()
        return [_point(metric, key, value) for key, value in rows]
    if metric == "sessions_outcome":
        bucket_expr = _bucket_expression(SessionRow.updated_at, bucket, dialect_name)
        statement = sa.select(
            bucket_expr,
            sa.func.sum(sa.case((SessionRow.status == "completed", 1), else_=0)),
            sa.func.sum(sa.case((SessionRow.status == "failed", 1), else_=0)),
            sa.func.sum(sa.case((SessionRow.status == "interrupted", 1), else_=0)),
        ).where(sa.and_(SessionRow.updated_at >= start, SessionRow.updated_at <= end)).group_by(bucket_expr).order_by(bucket_expr)
        with sessionmaker() as db:
            rows = db.execute(statement).all()
        return [{"t": str(key), "completed": int(completed or 0), "failed": int(failed or 0), "interrupted": int(interrupted or 0)} for key, completed, failed, interrupted in rows]

    bucket_expr = _bucket_expression(LlmCallMetric.finished_at, bucket, dialect_name)
    statement = sa.select(bucket_expr, sa.func.count(LlmCallMetric.id)).where(
        sa.and_(LlmCallMetric.finished_at >= start, LlmCallMetric.finished_at <= end)
    ).group_by(bucket_expr).order_by(bucket_expr)
    if metric == "llm_errors":
        statement = sa.select(
            bucket_expr,
            sa.func.sum(sa.case((sa.and_(LlmCallMetric.error.is_not(None), LlmCallMetric.error != ""), 1), else_=0)),
        ).where(sa.and_(LlmCallMetric.finished_at >= start, LlmCallMetric.finished_at <= end)).group_by(bucket_expr).order_by(bucket_expr)
    with sessionmaker() as db:
        rows = db.execute(statement).yield_per(1000)
    return [_point(metric, key, value) for key, value in rows]


def _aggregate_active_users(sessionmaker: Any, start: str, end: str, bucket: str) -> list[dict[str, Any]]:
    bucket_expr = _bucket_expression(LlmCallMetric.finished_at, bucket, _dialect_name(sessionmaker))
    statement = sa.select(bucket_expr, sa.func.count(sa.distinct(SessionRow.user_id))).select_from(
        LlmCallMetric.__table__.join(SessionRow.__table__, LlmCallMetric.session_id == SessionRow.id)
    ).where(sa.and_(LlmCallMetric.finished_at >= start, LlmCallMetric.finished_at <= end, SessionRow.user_id.is_not(None))).group_by(bucket_expr).order_by(bucket_expr)
    with sessionmaker() as db:
        rows = db.execute(statement).all()
    return [_point("active_users", key, value) for key, value in rows]


def _percentile(values: list[int], percentile: float) -> int | None:
    if not values:
        return None
    values.sort()
    index = max(0, min(len(values) - 1, ceil(len(values) * percentile) - 1))
    return int(values[index])


def _bucket_axis(start: datetime, end: datetime, bucket: str) -> list[str]:
    current = start.astimezone(LOCAL_TZ).date()
    last = end.astimezone(LOCAL_TZ).date()
    if bucket == "week":
        current -= timedelta(days=current.weekday())
    elif bucket == "month":
        current = current.replace(day=1)
    values: list[str] = []
    while current <= last:
        values.append(current.isoformat() if bucket != "month" else current.strftime("%Y-%m"))
        current = (current + timedelta(days=7 if bucket == "week" else 32)).replace(day=1) if bucket == "month" else current + timedelta(days=7 if bucket == "week" else 1)
    return values


def _fill_points(metric: str, points: list[dict[str, Any]], axis: list[str]) -> list[dict[str, Any]]:
    existing = {str(point["t"]): point for point in points}
    result: list[dict[str, Any]] = []
    for key in axis:
        if key in existing:
            result.append(existing[key])
        elif metric == "sessions_outcome":
            result.append({"t": key, "completed": 0, "failed": 0, "interrupted": 0})
        elif metric == "llm_latency":
            result.append({"t": key, "p50": None, "p95": None})
        else:
            result.append({"t": key, "v": 0})
    return result


def _aggregate_latency(sessionmaker: Any, start: str, end: str, bucket: str) -> list[dict[str, Any]]:
    bucket_expr = _bucket_expression(LlmCallMetric.finished_at, bucket, _dialect_name(sessionmaker))
    statement = sa.select(bucket_expr, LlmCallMetric.duration_ms).where(sa.and_(LlmCallMetric.finished_at >= start, LlmCallMetric.finished_at <= end, LlmCallMetric.duration_ms.is_not(None))).order_by(bucket_expr)
    capacity = 2048
    grouped: dict[str, list[int]] = {}
    seen: dict[str, int] = {}
    rng = random.Random(0)
    with sessionmaker() as db:
        rows = db.execute(statement.execution_options(stream_results=True)).yield_per(1000)
        for key, duration in rows:
            bucket_key = str(key)
            sample = grouped.setdefault(bucket_key, [])
            count = seen.get(bucket_key, 0) + 1
            seen[bucket_key] = count
            if len(sample) < capacity:
                sample.append(int(duration))
            else:
                index = rng.randrange(count)
                if index < capacity:
                    sample[index] = int(duration)
    return [{"t": key, "p50": _percentile(values, 0.5), "p95": _percentile(values, 0.95)} for key, values in sorted(grouped.items())]


def collect_trends(sessionmaker: Any, range_name: str, bucket: str, metrics: list[str], now: datetime | None = None) -> dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    start = now - timedelta(days=RANGES[range_name])
    start_iso, end_iso = _iso(start), _iso(now)
    axis = _bucket_axis(start, now, bucket)
    series: list[dict[str, Any]] = []
    for metric in metrics:
        try:
            if metric == "active_users":
                points = _aggregate_active_users(sessionmaker, start_iso, end_iso, bucket)
                item = {"metric": metric, "unit": "人", "basis": "llm_calls", "points": points}
            elif metric == "llm_latency":
                points = _aggregate_latency(sessionmaker, start_iso, end_iso, bucket)
                item = {"metric": metric, "unit": "ms", "points": points}
            else:
                points = _aggregate_counts(sessionmaker, metric, start_iso, end_iso, bucket)
                item = {"metric": metric, "unit": "个", "points": points}
                if metric == "sessions_outcome":
                    item["basis"] = "updated_at_approximation"
            if metric in LLM_METRICS:
                item["available_from"] = (now - timedelta(days=30)).astimezone(LOCAL_TZ).date().isoformat()
            if metric == "llm_latency":
                item["basis"] = "reservoir_sample_2048"
            item["points"] = _fill_points(metric, item["points"], axis)
            series.append(item)
        except Exception:
            logger.exception("管理员趋势指标聚合失败: %s", metric)
            series.append({"metric": metric, "unit": "ms" if metric == "llm_latency" else ("人" if metric == "active_users" else "个"), "points": [], "error": "aggregation_failed"})
    return {"range": range_name, "bucket": bucket, "series": series}
