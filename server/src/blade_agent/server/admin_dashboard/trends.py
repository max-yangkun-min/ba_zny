from __future__ import annotations

from datetime import datetime, timedelta, timezone
import logging
from typing import Any

import sqlalchemy as sa

from blade_agent.host.db_models import SessionRow
from blade_agent.host.sessions.payload_log_store import METRICS_RETENTION_DAYS

from . import rollup

logger = logging.getLogger(__name__)

LOCAL_TZ = rollup.LOCAL_TZ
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
_LLM_BASIS = {
    "llm_latency": "daily_latency_histogram",
}
_DEFAULT_LLM_BASIS = "daily_rollup"
_UNITS = {"llm_latency": "ms", "active_users": "人"}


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


def _session_points(sessionmaker: Any, metric: str, start: str, end: str, bucket: str) -> list[dict[str, Any]]:
    """会话指标实时聚合：sessions 只有数千行且已有索引，见设计文档 §3.4。"""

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


def _llm_points(window: rollup.RollupWindow, bucket: str, metric: str) -> list[dict[str, Any]]:
    """把每日预聚合按桶合并——天 → 周/月 的合并与调用量无关，只与天数有关。"""

    if metric == "llm_latency":
        merged: dict[str, dict[int, int]] = {}
        for day, item in window.days.items():
            if item.bins:
                rollup.merge_bins(merged.setdefault(rollup.bucket_key(day, bucket), {}), item.bins)
        return [
            {
                "t": key,
                "p50": rollup.percentile_from_bins(bins, 0.5),
                "p95": rollup.percentile_from_bins(bins, 0.95),
            }
            for key, bins in sorted(merged.items())
        ]
    if metric == "active_users":
        grouped: dict[str, set[str]] = {}
        for day, item in window.days.items():
            grouped.setdefault(rollup.bucket_key(day, bucket), set()).update(item.users)
        return [_point(metric, key, len(users)) for key, users in sorted(grouped.items())]
    attribute = "errors" if metric == "llm_errors" else "calls"
    totals: dict[str, int] = {}
    for day, item in window.days.items():
        key = rollup.bucket_key(day, bucket)
        totals[key] = totals.get(key, 0) + getattr(item, attribute)
    return [_point(metric, key, value) for key, value in sorted(totals.items())]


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


def _unit(metric: str) -> str:
    return _UNITS.get(metric, "个")


def collect_trends(sessionmaker: Any, range_name: str, bucket: str, metrics: list[str], now: datetime | None = None) -> dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    # 范围按北京时间整日对齐。预聚合是日粒度的：若用「now 减去 N 天」那个瞬时点当起点，
    # 首桶只能算到半天，而会话指标按瞬时点过滤、LLM 指标按整日读，同一张图上两条曲线覆盖的
    # 区间还不一样。对齐到首日 00:00 (+08:00) 后，所有序列覆盖同一段区间，首桶也是一个完整自然日。
    start_day = rollup.today_local(now) - timedelta(days=RANGES[range_name])
    start = datetime.combine(start_day, datetime.min.time(), tzinfo=LOCAL_TZ)
    start_iso, end_iso = _iso(start), _iso(now)
    axis = _bucket_axis(start, now, bucket)
    needs_rollup = any(metric in LLM_METRICS for metric in metrics)
    window = (
        rollup.read_window(sessionmaker, start_day.isoformat(), rollup.today_local(now).isoformat())
        if needs_rollup
        else rollup.RollupWindow(days={}, fresh_at=None)
    )
    available_from = (now - timedelta(days=METRICS_RETENTION_DAYS)).astimezone(LOCAL_TZ).date().isoformat()
    series: list[dict[str, Any]] = []
    for metric in metrics:
        try:
            if metric in LLM_METRICS:
                item: dict[str, Any] = {
                    "metric": metric,
                    "unit": _unit(metric),
                    "basis": _LLM_BASIS.get(metric, _DEFAULT_LLM_BASIS),
                    "available_from": available_from,
                    "points": _llm_points(window, bucket, metric),
                }
            else:
                item = {"metric": metric, "unit": _unit(metric), "points": _session_points(sessionmaker, metric, start_iso, end_iso, bucket)}
                if metric == "sessions_outcome":
                    item["basis"] = "updated_at_approximation"
            item["points"] = _fill_points(metric, item["points"], axis)
            series.append(item)
        except Exception:
            logger.exception("管理员趋势指标聚合失败: %s", metric)
            series.append({"metric": metric, "unit": _unit(metric), "points": [], "error": "aggregation_failed"})
    return {"range": range_name, "bucket": bucket, "series": series, "data_fresh_at": window.fresh_at}
