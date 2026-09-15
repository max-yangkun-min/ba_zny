"""运营中心趋势的每日预聚合。

请求路径原来要逐项串行扫明细：`llm_latency` 把窗口内 7 万行 `duration_ms` 搬进 Python 做蓄水池
抽样，其余指标用不可索引的分桶表达式全表扫描，延迟随数据量线性上升。这里把聚合搬到后台，请求只读
预聚合表。

刷新是**按窗口重算**而不是按天增量累加：明细行会被会话删除（``PayloadLogStore._purge_session_sync``）
和留存清理（``_purge_metrics_before_sync``）删掉，增量累加感知不到删除，重算天然幂等。

多 worker 下只有 daemon worker 跑汇总（:func:`should_run_here`）：其余 worker 各算一遍没有意义，
而且按天并发重算同一批行会在 PostgreSQL 上行锁互等（见 CLAUDE.md「尖锐边界」）。
"""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from math import ceil, log
from time import monotonic
from typing import Any

import sqlalchemy as sa

from blade_agent.host.db import dialect_insert
from blade_agent.host.db_models import LlmCallMetric, SessionRow
from blade_agent.host.worker_roles import is_daemon_worker, is_multi_worker
from blade_agent.server.db_models import AdminTrendDaily, AdminTrendDailyUser

logger = logging.getLogger(__name__)

LOCAL_TZ = timezone(timedelta(hours=8))

# 必须覆盖趋势页最大的时间范围（90d）。窗口外的行会被清理。
WINDOW_DAYS = 90
# 每个 tick 重算「今天 + 昨天」：当天在滚动，昨天兜迟到写入。
LIVE_WINDOW_DAYS = 2
TICK_SECONDS = 60.0
# 全窗口对账：修正会话删除、留存清理造成的删除漂移，并清理窗口外的行。
RECONCILE_SECONDS = 1800.0
# 启动回填的耗时上限。超时就把剩下的交给第一轮对账，不拖住服务就绪。
STARTUP_BUDGET_SECONDS = 20.0
# 上面的预算是协作式的（每 4096 行检查一次），取数和落库仍可能被慢查询或锁等住。
# 启动路径必须有一个真正的墙钟上界：容器就绪窗口只有 60 秒，超了入口脚本会杀掉所有子进程重启。
STARTUP_DEADLINE_SECONDS = 30.0

# 响应时间桶：1.02^i 毫秒的几何级数，相对误差恒为 <=2%，与量级无关。
BIN_RATIO = 1.02
BIN_CAP_MS = 600_000
_LOG_RATIO = log(BIN_RATIO)
MAX_BIN = ceil(log(BIN_CAP_MS) / _LOG_RATIO)

_ROWS_PER_BUDGET_CHECK = 4096


def should_run_here() -> bool:
    """本进程是否负责汇总。单 worker 部署没有 daemon 标志，由该进程自己跑。"""

    return is_daemon_worker() or not is_multi_worker()


def today_local(now: datetime) -> date:
    return now.astimezone(LOCAL_TZ).date()


def _day_iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _local_day(value: str) -> str | None:
    """UTC ISO 字符串 → 北京时间日期。解析不了的返回 None（由调用方计数告警）。"""

    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(LOCAL_TZ).date().isoformat()


def bucket_key(day: str, bucket: str) -> str:
    """日 → 日/周（周一）/月 的桶键，与 ``trends._bucket_axis`` 的取值完全对齐。"""

    if bucket == "day":
        return day
    current = date.fromisoformat(day)
    if bucket == "month":
        return current.strftime("%Y-%m")
    return (current - timedelta(days=current.weekday())).isoformat()


# ---------------------------------------------------------------------------
# 响应时间直方图
# ---------------------------------------------------------------------------


def bin_index(duration_ms: int) -> int:
    if duration_ms <= 1:
        return 1
    return min(MAX_BIN, ceil(log(duration_ms) / _LOG_RATIO))


def bin_value(index: int) -> int:
    """桶的上界——回报上界即「不超过该值」，对使用方是保守估计。"""

    if index >= MAX_BIN:
        return BIN_CAP_MS
    return max(1, round(BIN_RATIO**index))


def percentile_from_bins(bins: dict[int, int], percentile: float) -> int | None:
    total = sum(bins.values())
    if total <= 0:
        return None
    target = max(1, ceil(total * percentile))
    seen = 0
    for index in sorted(bins):
        seen += bins[index]
        if seen >= target:
            return bin_value(index)
    return None


def merge_bins(target: dict[int, int], source: dict[int, int]) -> None:
    for index, count in source.items():
        target[index] = target.get(index, 0) + count


# ---------------------------------------------------------------------------
# 明细 → 每日聚合
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class DayAggregate:
    calls: int = 0
    errors: int = 0
    bins: dict[int, int] = field(default_factory=dict)
    users: set[str] = field(default_factory=set)


def _session_users(sessionmaker: Any) -> dict[str, str | None]:
    """会话 → 用户映射。会话只有数千行，比在明细上做 join 便宜。"""

    statement = sa.select(SessionRow.id, SessionRow.user_id)
    with sessionmaker() as db:
        return {str(session_id): user_id for session_id, user_id in db.execute(statement)}


def _aggregate_window(
    sessionmaker: Any, start_iso: str, end_iso: str, *, deadline: float | None
) -> dict[str, DayAggregate] | None:
    """一趟流式扫描出窗口内每天的调用数、错误数、响应时间分布与去重用户。

    超过 ``deadline``（monotonic 秒）返回 None——部分结果会被丢掉，由下一轮无预算的对账补齐。
    """

    users_by_session = _session_users(sessionmaker)
    statement = (
        sa.select(
            LlmCallMetric.finished_at,
            LlmCallMetric.session_id,
            LlmCallMetric.duration_ms,
            LlmCallMetric.error,
        )
        .where(
            sa.and_(
                LlmCallMetric.finished_at >= start_iso,
                LlmCallMetric.finished_at <= end_iso,
            )
        )
        .execution_options(stream_results=True)
    )
    days: dict[str, DayAggregate] = {}
    unreadable = 0
    with sessionmaker() as db:
        rows = db.execute(statement).yield_per(1000)
        for index, (finished_at, session_id, duration_ms, error) in enumerate(rows):
            if deadline is not None and index % _ROWS_PER_BUDGET_CHECK == 0 and monotonic() > deadline:
                logger.warning("趋势预聚合回填超出时间上限，已处理 %d 行，交由下一轮对账", index)
                return None
            day = _local_day(str(finished_at))
            if day is None:
                unreadable += 1
                continue
            aggregate = days.get(day)
            if aggregate is None:
                aggregate = days[day] = DayAggregate()
            aggregate.calls += 1
            if error:
                aggregate.errors += 1
            if duration_ms is not None:
                bucket = bin_index(int(duration_ms))
                aggregate.bins[bucket] = aggregate.bins.get(bucket, 0) + 1
            user_id = users_by_session.get(str(session_id), None)
            if user_id is not None:
                aggregate.users.add(str(user_id))
    if unreadable:
        logger.warning("趋势预聚合跳过 %d 行无法解析的 finished_at", unreadable)
    return days


# ---------------------------------------------------------------------------
# 落库
# ---------------------------------------------------------------------------


def _bins_json(bins: dict[int, int]) -> str:
    return json.dumps(bins, separators=(",", ":"), sort_keys=True)


def _read_stored(sessionmaker: Any, days: list[str]) -> tuple[dict[str, tuple[int, int, str]], dict[str, set[str]]]:
    with sessionmaker() as db:
        rows = db.execute(
            sa.select(
                AdminTrendDaily.day,
                AdminTrendDaily.calls,
                AdminTrendDaily.errors,
                AdminTrendDaily.latency_bins,
            ).where(AdminTrendDaily.day.in_(days))
        ).all()
        user_rows = db.execute(
            sa.select(AdminTrendDailyUser.day, AdminTrendDailyUser.user_id).where(
                AdminTrendDailyUser.day.in_(days)
            )
        ).all()
    stored = {str(day): (int(calls), int(errors), str(bins)) for day, calls, errors, bins in rows}
    stored_users: dict[str, set[str]] = {}
    for day, user_id in user_rows:
        stored_users.setdefault(str(day), set()).add(str(user_id))
    return stored, stored_users


def _write_day(
    sessionmaker: Any,
    day: str,
    *,
    calls: int,
    errors: int,
    bins: str,
    users: set[str],
    built_at: str,
) -> None:
    """单日独立事务：只锁这一天（及其用户行），多进程并发时锁顺序一致，不会互锁。"""

    with sessionmaker() as db:
        statement = dialect_insert(db)(AdminTrendDaily).values(
            day=day,
            calls=calls,
            errors=errors,
            latency_bins=bins,
            built_at=built_at,
        )
        excluded = statement.excluded
        db.execute(
            statement.on_conflict_do_update(
                index_elements=["day"],
                set_={
                    "calls": excluded.calls,
                    "errors": excluded.errors,
                    "latency_bins": excluded.latency_bins,
                    "built_at": excluded.built_at,
                },
            )
        )
        db.execute(sa.delete(AdminTrendDailyUser).where(AdminTrendDailyUser.day == day))
        if users:
            db.execute(
                sa.insert(AdminTrendDailyUser),
                [{"day": day, "user_id": user_id} for user_id in sorted(users)],
            )
        db.commit()


def _touch_day(sessionmaker: Any, day: str, built_at: str) -> None:
    """只推进 built_at：数据没变也要让「数据更新于 X 前」反映本轮重算，否则它只会一路变旧。"""

    with sessionmaker() as db:
        db.execute(
            sa.update(AdminTrendDaily)
            .where(AdminTrendDaily.day == day)
            .values(built_at=built_at)
        )
        db.commit()


def _persist(
    sessionmaker: Any,
    days: list[str],
    aggregates: dict[str, DayAggregate],
    *,
    built_at: str,
    prune_before: str | None,
    touch: bool,
) -> int:
    """只写与现有行有差异的天——稳态下多数轮次是零写入。

    ``touch`` 为真时（交易日刷新），内容没变的行也推进 ``built_at``：它是页面「数据更新于
    X 前」的依据，不推进就会随着时间一路变旧。对账轮次不需要，它只负责把数据改对。
    """

    stored, stored_users = _read_stored(sessionmaker, days) if days else ({}, {})
    written = 0
    for day in days:
        aggregate = aggregates.get(day)
        desired_users = aggregate.users if aggregate else set()
        existing = stored.get(day)
        if aggregate is None and existing is None:
            continue
        calls = aggregate.calls if aggregate else 0
        errors = aggregate.errors if aggregate else 0
        bins = _bins_json(aggregate.bins) if aggregate else "{}"
        if existing == (calls, errors, bins) and stored_users.get(day, set()) == desired_users:
            if touch:
                _touch_day(sessionmaker, day, built_at)
            continue
        _write_day(
            sessionmaker,
            day,
            calls=calls,
            errors=errors,
            bins=bins,
            users=desired_users,
            built_at=built_at,
        )
        written += 1
    if prune_before is not None:
        with sessionmaker() as db:
            db.execute(sa.delete(AdminTrendDailyUser).where(AdminTrendDailyUser.day < prune_before))
            db.execute(sa.delete(AdminTrendDaily).where(AdminTrendDaily.day < prune_before))
            db.commit()
    return written


def window_days(now: datetime, *, days: int = WINDOW_DAYS) -> list[str]:
    end = today_local(now)
    return [(end - timedelta(days=offset)).isoformat() for offset in range(days, -1, -1)]


def _refresh(
    sessionmaker: Any,
    days: list[str],
    *,
    now: datetime,
    deadline: float | None,
    prune_before: str | None,
    touch: bool,
) -> int:
    ordered = sorted(days)
    start = date.fromisoformat(ordered[0])
    # 桶按北京时间切分，窗口起点要回到该日 00:00 (+08:00) 对应的 UTC 时刻。
    start_iso = _day_iso(datetime.combine(start, datetime.min.time(), tzinfo=LOCAL_TZ))
    end_iso = _day_iso(now)
    aggregates = _aggregate_window(sessionmaker, start_iso, end_iso, deadline=deadline)
    if aggregates is None:
        return 0
    return _persist(
        sessionmaker,
        ordered,
        aggregates,
        built_at=end_iso,
        prune_before=prune_before,
        touch=touch,
    )


def refresh_live_window(sessionmaker: Any, *, now: datetime | None = None) -> int:
    """重算「今天 + 昨天」——当天在滚动，昨天兜迟到写入。"""

    current = now or datetime.now(timezone.utc)
    end = today_local(current)
    days = [(end - timedelta(days=offset)).isoformat() for offset in range(LIVE_WINDOW_DAYS - 1, -1, -1)]
    return _refresh(sessionmaker, days, now=current, deadline=None, prune_before=None, touch=True)


def reconcile_window(
    sessionmaker: Any, *, now: datetime | None = None, time_budget_s: float | None = None
) -> bool:
    """整个窗口重算 + 清理窗口外的行。返回是否在时间上限内跑完。"""

    current = now or datetime.now(timezone.utc)
    days = window_days(current)
    deadline = monotonic() + time_budget_s if time_budget_s is not None else None
    written = _refresh(sessionmaker, days, now=current, deadline=deadline, prune_before=days[0], touch=False)
    completed = not (deadline is not None and monotonic() > deadline)
    if written:
        logger.info("运营中心趋势预聚合已刷新 %d 天", written)
    return completed


async def run_rollup_loop(sessionmaker: Any, *, freshly_reconciled: bool) -> None:
    """后台刷新循环。``freshly_reconciled=False`` 表示启动回填被时间上限截断，先补一轮。"""

    last_reconcile = monotonic() if freshly_reconciled else 0.0
    while True:
        await asyncio.sleep(TICK_SECONDS)
        try:
            await asyncio.to_thread(refresh_live_window, sessionmaker)
            if monotonic() - last_reconcile >= RECONCILE_SECONDS:
                await asyncio.to_thread(reconcile_window, sessionmaker)
                last_reconcile = monotonic()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("运营中心趋势预聚合刷新失败")


# ---------------------------------------------------------------------------
# 读取
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class DayRollup:
    calls: int
    errors: int
    bins: dict[int, int]
    users: frozenset[str]


@dataclass(frozen=True, slots=True)
class RollupWindow:
    days: dict[str, DayRollup]
    fresh_at: str | None


def read_window(sessionmaker: Any, start_day: str, end_day: str) -> RollupWindow:
    with sessionmaker() as db:
        rows = db.execute(
            sa.select(
                AdminTrendDaily.day,
                AdminTrendDaily.calls,
                AdminTrendDaily.errors,
                AdminTrendDaily.latency_bins,
                AdminTrendDaily.built_at,
            ).where(sa.and_(AdminTrendDaily.day >= start_day, AdminTrendDaily.day <= end_day))
        ).all()
        user_rows = db.execute(
            sa.select(AdminTrendDailyUser.day, AdminTrendDailyUser.user_id).where(
                sa.and_(AdminTrendDailyUser.day >= start_day, AdminTrendDailyUser.day <= end_day)
            )
        ).all()

    users: dict[str, set[str]] = {}
    for day, user_id in user_rows:
        users.setdefault(str(day), set()).add(str(user_id))

    days: dict[str, DayRollup] = {}
    fresh_at: str | None = None
    for day, calls, errors, bins, built_at in rows:
        key = str(day)
        if fresh_at is None or str(built_at) > fresh_at:
            fresh_at = str(built_at)
        try:
            parsed = json.loads(str(bins))
        except ValueError:
            logger.warning("趋势预聚合的 latency_bins 无法解析：%s", key)
            parsed = {}
        days[key] = DayRollup(
            calls=int(calls),
            errors=int(errors),
            bins={int(index): int(count) for index, count in parsed.items()},
            users=frozenset(users.get(key, ())),
        )
    return RollupWindow(days=days, fresh_at=fresh_at)
