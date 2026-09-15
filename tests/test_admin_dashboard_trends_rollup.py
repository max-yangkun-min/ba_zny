from __future__ import annotations

from datetime import datetime, timedelta, timezone

import sqlalchemy as sa

from blade_agent.host.db_models import LlmCallMetric, SessionRow
from blade_agent.server.admin_dashboard import rollup
from blade_agent.server.admin_dashboard.trends import collect_trends
from blade_agent.server.db_models import AdminTrendDaily, AdminTrendDailyUser

NOW = datetime(2026, 9, 3, 12, tzinfo=timezone.utc)


def _seed_calls(user_db, rows: list[tuple[str, str, str, str, int]]) -> None:
    """rows: (metric_id, session_id, finished_at, user_id, duration_ms)"""

    with user_db._sessionmaker() as db:
        for session_id, user_id in {(row[1], row[3]) for row in rows}:
            db.add(
                SessionRow(
                    id=session_id,
                    intent="seed",
                    status="completed",
                    created_at="2026-08-31T00:00:00+00:00",
                    updated_at="2026-08-31T00:00:00+00:00",
                    user_id=user_id,
                )
            )
        for metric_id, session_id, finished_at, _user_id, duration_ms in rows:
            db.add(
                LlmCallMetric(
                    id=metric_id,
                    session_id=session_id,
                    loop_name="root",
                    model="m",
                    finished_at=finished_at,
                    duration_ms=duration_ms,
                )
            )
        db.commit()


def _series(user_db, bucket: str, metrics: list[str]) -> dict[str, list[dict]]:
    data = collect_trends(user_db._sessionmaker, "30d", bucket, metrics, now=NOW)
    return {item["metric"]: item["points"] for item in data["series"]}


def _point(points: list[dict], key: str) -> dict:
    return next(point for point in points if point["t"] == key)


def test_month_bucket_merges_users_and_latency_across_days(user_db) -> None:
    _seed_calls(
        user_db,
        [
            ("a1", "s1", "2026-09-01T02:00:00+00:00", "u1", 100),
            ("a2", "s2", "2026-09-02T02:00:00+00:00", "u2", 9000),
            ("a3", "s2", "2026-09-02T03:00:00+00:00", "u2", 10000),
        ],
    )
    rollup.reconcile_window(user_db._sessionmaker, now=NOW)

    month = _series(user_db, "month", ["active_users", "llm_calls", "llm_latency"])
    assert _point(month["llm_calls"], "2026-09")["v"] == 3
    # 跨天去重：u2 在两天都有调用，并集只有两个人。
    assert _point(month["active_users"], "2026-09")["v"] == 2
    # 跨天合并后中位数是 9000 那条，直方图相加不应丢掉任何一天。
    assert abs(_point(month["llm_latency"], "2026-09")["p50"] - 9000) / 9000 <= 0.02

    day = _series(user_db, "day", ["active_users", "llm_calls"])
    assert _point(day["llm_calls"], "2026-09-01")["v"] == 1
    assert _point(day["llm_calls"], "2026-09-02")["v"] == 2
    assert _point(day["active_users"], "2026-09-01")["v"] == 1
    assert _point(day["active_users"], "2026-09-02")["v"] == 1


def test_reconcile_converges_after_metrics_are_deleted(user_db) -> None:
    _seed_calls(
        user_db,
        [
            ("b1", "s1", "2026-09-02T02:00:00+00:00", "u1", 100),
            ("b2", "s2", "2026-09-02T03:00:00+00:00", "u2", 200),
        ],
    )
    rollup.reconcile_window(user_db._sessionmaker, now=NOW)
    before = _series(user_db, "day", ["llm_calls", "active_users"])
    assert _point(before["llm_calls"], "2026-09-02")["v"] == 2
    assert _point(before["active_users"], "2026-09-02")["v"] == 2

    # 会话删除会级联删掉明细；按天增量累加感知不到删除，重算必须收敛回明细口径。
    with user_db._sessionmaker() as db:
        db.execute(sa.delete(LlmCallMetric))
        db.commit()
    rollup.reconcile_window(user_db._sessionmaker, now=NOW)

    after = _series(user_db, "day", ["llm_calls", "active_users"])
    assert _point(after["llm_calls"], "2026-09-02")["v"] == 0
    assert _point(after["active_users"], "2026-09-02")["v"] == 0


def test_live_refresh_skips_unchanged_days_but_advances_freshness(user_db) -> None:
    _seed_calls(user_db, [("c1", "s1", "2026-09-03T02:00:00+00:00", "u1", 100)])

    assert rollup.refresh_live_window(user_db._sessionmaker, now=NOW) == 1
    assert rollup.refresh_live_window(user_db._sessionmaker, now=NOW) == 0

    # 内容没变就不再写库，但 built_at 必须推进：页面「数据更新于 X 前」以它为据，
    # 不推进就会随着时间一路变旧，看起来像汇总停了。
    later = NOW + timedelta(minutes=5)
    assert rollup.refresh_live_window(user_db._sessionmaker, now=later) == 0
    window = rollup.read_window(user_db._sessionmaker, "2026-09-03", "2026-09-03")
    assert window.fresh_at == later.isoformat()


def test_reconcile_prunes_rows_outside_the_window(user_db) -> None:
    with user_db._sessionmaker() as db:
        db.add(AdminTrendDaily(day="2020-01-01", calls=5, errors=0, latency_bins="{}", built_at="2020-01-02T00:00:00+00:00"))
        db.add(AdminTrendDailyUser(day="2020-01-01", user_id="u1"))
        db.commit()

    rollup.reconcile_window(user_db._sessionmaker, now=NOW)

    with user_db._sessionmaker() as db:
        assert db.execute(sa.select(AdminTrendDaily.day)).scalars().all() == []
        assert db.execute(sa.select(AdminTrendDailyUser.day)).scalars().all() == []


def test_percentile_reports_bin_upper_bound_within_two_percent() -> None:
    bins: dict[int, int] = {}
    for value in [120, 480, 900, 1500, 2400, 3900, 6000, 9000, 14000, 22000]:
        index = rollup.bin_index(value)
        bins[index] = bins.get(index, 0) + 1

    for percentile, expected in ((0.5, 2400), (0.95, 22000)):
        reported = rollup.percentile_from_bins(bins, percentile)
        assert reported is not None
        assert abs(reported - expected) / expected <= 0.02
        assert reported >= expected  # 回报桶上界，永不低估
    assert rollup.percentile_from_bins({}, 0.5) is None
    assert rollup.bin_value(rollup.MAX_BIN) == rollup.BIN_CAP_MS
