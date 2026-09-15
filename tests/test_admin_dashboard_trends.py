from __future__ import annotations

from datetime import datetime, timezone

from blade_agent.host.db_models import LlmCallMetric, SessionRow
from blade_agent.server.admin_dashboard import rollup
from blade_agent.server.admin_dashboard.trends import collect_trends

NOW = datetime(2026, 9, 3, 12, tzinfo=timezone.utc)


def _seed(user_db) -> None:
    with user_db._sessionmaker() as db:
        db.add_all(
            [
                SessionRow(id="s1", intent="one", status="completed", created_at="2026-08-31T16:00:00+00:00", updated_at="2026-09-01T01:00:00+00:00", user_id="u1"),
                SessionRow(id="s2", intent="two", status="failed", created_at="2026-09-01T02:00:00+00:00", updated_at="2026-09-01T03:00:00+00:00", user_id="u2"),
            ]
        )
        db.add_all(
            [
                LlmCallMetric(id="m1", session_id="s1", loop_name="root", model="m", finished_at="2026-09-01T01:10:00+00:00", duration_ms=100),
                LlmCallMetric(id="m2", session_id="s1", loop_name="root", model="m", finished_at="2026-09-01T01:20:00+00:00", duration_ms=300, error="bad"),
                LlmCallMetric(id="m3", session_id="s2", loop_name="root", model="m", finished_at="2026-09-01T03:20:00+00:00", duration_ms=200),
            ]
        )
        db.commit()


def test_collect_trends_buckets_metrics_and_retention(user_db) -> None:
    _seed(user_db)
    rollup.reconcile_window(user_db._sessionmaker, now=NOW)

    data = collect_trends(
        user_db._sessionmaker,
        "7d",
        "day",
        ["active_users", "sessions_created", "sessions_outcome", "llm_calls", "llm_errors", "llm_latency"],
        now=NOW,
    )
    by_metric = {item["metric"]: item for item in data["series"]}
    def point(metric: str) -> dict:
        return next(p for p in by_metric[metric]["points"] if p["t"] == "2026-09-01")
    assert point("active_users") == {"t": "2026-09-01", "v": 2}
    assert point("sessions_created") == {"t": "2026-09-01", "v": 2}
    assert point("sessions_outcome") == {"t": "2026-09-01", "completed": 1, "failed": 1, "interrupted": 0}
    assert point("llm_calls") == {"t": "2026-09-01", "v": 3}
    assert point("llm_errors") == {"t": "2026-09-01", "v": 1}
    # 分位数按直方图桶的上界回报，契约是「与精确值相差不超过 2%」。
    latency = point("llm_latency")
    assert latency["p50"] is not None and abs(latency["p50"] - 200) / 200 <= 0.02
    assert latency["p95"] is not None and abs(latency["p95"] - 300) / 300 <= 0.02
    assert by_metric["llm_calls"]["points"][0]["v"] == 0
    assert by_metric["llm_calls"]["available_from"] == "2026-08-04"
    assert by_metric["llm_calls"]["basis"] == "daily_rollup"
    assert by_metric["llm_latency"]["basis"] == "daily_latency_histogram"
    assert data["data_fresh_at"] is not None


def test_range_starts_at_local_midnight_so_series_cover_the_same_window(user_db) -> None:
    """首桶是完整自然日：同一时刻的会话与调用必须同时落在第一桶里。

    若范围从「now 减 N 天」那个瞬时点起算，LLM 指标按整日读预聚合、会话指标按瞬时点过滤，
    同一个时刻会一边算一边不算，同一张图上两条曲线覆盖的区间就不一样了。
    """

    with user_db._sessionmaker() as db:
        db.add(SessionRow(id="edge", intent="edge", status="completed", created_at="2026-08-27T02:00:00+00:00", updated_at="2026-08-27T02:00:00+00:00", user_id="u1"))
        db.add(LlmCallMetric(id="edge-m", session_id="edge", loop_name="root", model="m", finished_at="2026-08-27T02:00:00+00:00", duration_ms=100))
        db.commit()
    rollup.reconcile_window(user_db._sessionmaker, now=NOW)

    data = collect_trends(user_db._sessionmaker, "7d", "day", ["sessions_created", "llm_calls"], now=NOW)
    counts = {item["metric"]: {point["t"]: point["v"] for point in item["points"]} for item in data["series"]}
    # 首日 00:00 (+08:00) 之前的调用不算，整日之内的都算；两条序列口径一致。
    assert counts["sessions_created"]["2026-08-27"] == 1
    assert counts["llm_calls"]["2026-08-27"] == 1


def test_collect_trends_empty_database_returns_stable_zero_axis(user_db) -> None:
    data = collect_trends(
        user_db._sessionmaker, "7d", "day", ["sessions_created", "llm_latency"],
        now=NOW,
    )
    assert len(data["series"][0]["points"]) == 8
    assert all(point["v"] == 0 for point in data["series"][0]["points"])
    assert all(point["p50"] is None and point["p95"] is None for point in data["series"][1]["points"])


def test_trends_rejects_unknown_metric_and_requires_admin(user_db, monkeypatch) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from blade_agent.server import deps
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import admin_dashboard

    user_db.grant_admin("admin")
    monkeypatch.setattr(admin_dashboard, "_sessionmaker", lambda: user_db._sessionmaker)
    app = FastAPI()
    app.include_router(admin_dashboard.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: AuthenticatedUser(user_id="admin", username="admin", avatar_url=None)
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    client = TestClient(app)
    assert client.get("/api/admin/dashboard/trends?metrics=unknown").status_code == 422
    assert client.get("/api/admin/dashboard/trends?range=365d").status_code == 422
    # 预聚合表就是跨 worker 的共享缓存，响应里不再有进程内缓存字段，只有数据新鲜度。
    response = client.get("/api/admin/dashboard/trends").json()
    assert "data_fresh_at" in response
    assert "cache" not in response
    app.dependency_overrides[deps.get_current_auth] = lambda: AuthenticatedUser(user_id="user", username="user", avatar_url=None)
    assert client.get("/api/admin/dashboard/trends").status_code == 403
