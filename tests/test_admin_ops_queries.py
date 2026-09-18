from __future__ import annotations

from math import ceil

import pytest
import sqlalchemy as sa

from blade_agent.host.db_models import (
    OpsBatch, OpsFailureEvent, OpsIssue, OpsIssueSession, OpsSessionAnalysis,
    OpsSessionTag, OpsTag, SessionRow,
)
from blade_agent.host.operations_analytics import OperationsAnalyticsStore
from blade_agent.server.routes import admin_ops

START = "2026-09-17T00:00:00Z"
END = "2026-09-17T00:00:00Z"
DATES = [START, "2026-09-17T08:00:00+08:00", "2026-09-17T00:00:00", "2026-09-18T00:00:00Z", "invalid"]


def seed(store, count=12, batch_count=3):
    with store._sessionmaker() as db:
        tag = OpsTag(name="任务A", type="task")
        db.add(tag)
        db.flush()
        for i in range(count):
            db.add(SessionRow(id=f"s{i:04}", intent=f"  会话{i}  ", user_id="private-user",
                              created_at=DATES[i % len(DATES)], updated_at=START))
        for b in range(batch_count + 1):
            batch_id = f"b{b}"
            db.add(OpsBatch(id=batch_id, trigger_type="manual", started_at=f"2026-09-17T00:00:0{b}Z",
                            analysis_start=START, analysis_end=START,
                            status="completed" if b < batch_count else "running",
                            owner="owner", heartbeat_at=START, lease_expires_at=START))
            db.flush()
            for i in range(count + 1):
                sid = f"s{i:04}" if i < count else "deleted"
                db.add(OpsSessionAnalysis(batch_id=batch_id, session_id=sid,
                                          capabilities_json='["能力A", "能力A"]', inspected=True, detour=True))
                db.add(OpsSessionTag(batch_id=batch_id, session_id=sid, tag_id=tag.id))
                for _ in range(2):
                    db.add(OpsFailureEvent(batch_id=batch_id, session_id=sid))
            db.add(OpsFailureEvent(batch_id=batch_id, session_id="not-analyzed"))
        db.flush()
        for i in range(count):
            issue = OpsIssue(batch_id="b0", tag_id=tag.id, description=f"问题{i}", impact_count=count - i)
            db.add(issue)
            db.flush()
            db.add_all([OpsIssueSession(issue_id=issue.id, session_id=f"s{i:04}"),
                        OpsIssueSession(issue_id=issue.id, session_id="deleted")])
        db.add(OpsIssue(batch_id="b0", description="无关联问题"))
        db.add(OpsIssue(batch_id=f"b{batch_count}", description="运行中问题", impact_count=999))
        db.commit()


def read_all(module, start, end):
    return {name: getattr(module, name)(start=start, end=end) for name in
            ("overview", "tasks", "capabilities", "issues", "detours", "compare")} | {
        "task_sessions": module.task_sessions("任务A", start=start, end=end),
        "capability_sessions": module.capability_sessions("能力A", start=start, end=end),
    }


@pytest.mark.parametrize("count", [12, 520], ids=["small", "over-in-chunk"])
def test_queries_are_batched_and_preserve_filter_semantics(tmp_path, monkeypatch, count):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    seed(store, count)
    monkeypatch.setattr(admin_ops, "_store", lambda: store)
    engine = store._sessionmaker.kw["bind"]
    statements = []

    def capture(_conn, _cursor, statement, _parameters, _context, _many):
        statements.append(statement)

    sa.event.listen(engine, "before_cursor_execute", capture)
    try:
        for start, end in [(None, None), (START, END)]:
            statements.clear()
            result = read_all(admin_ops, start, end)
            # Cold reads add two small revision queries per cached result (8 total).
            assert len(statements) <= 32 + 8 * ceil((count + 1) / 500)
            assert all("result_yaml" not in sql for sql in statements)
            statements.clear()
            assert read_all(admin_ops, start, end) == result
            assert len(statements) == 18  # 16 revision checks + live overview/settings.
            assert all("ops_session_analysis" not in sql and "ops_session_tag" not in sql for sql in statements)
            filtered = start is not None
            existing_count = sum(i % 5 < 3 for i in range(count)) if filtered else count
            analysis_count = existing_count if filtered else count + 1
            assert result["tasks"]["items"] == [{"name": "任务A", "count": analysis_count, "session_count": analysis_count}]
            capability = next(item for item in result["capabilities"]["items"] if item["name"] == "能力A")
            assert capability["session_count"] == analysis_count
            assert result["overview"]["coverage"]["total_sessions"] == analysis_count
            assert result["overview"]["latest_run"]["status"] == "running"
            assert len(result["detours"]["items"]) == existing_count * 3
            assert len(result["issues"]["items"]) == existing_count + (0 if filtered else 1)
            assert result["issues"]["items"][0]["impact_count"] == count
            for item in result["compare"]["items"]:
                assert item["session_count"] == analysis_count
                assert item["failure_count"] == analysis_count * 2
                assert item["failed_session_count"] == analysis_count
                assert item["failure_rate"] == 1
            for key in ("task_sessions", "capability_sessions"):
                sessions = result[key]["items"]
                assert len(sessions) == existing_count
                assert [s["id"] for s in sessions] == sorted(s["id"] for s in sessions)
                assert all(s["user_id"] == "用户" for s in sessions)
    finally:
        sa.event.remove(engine, "before_cursor_execute", capture)


def test_cache_expiry_and_cross_worker_invalidation(tmp_path, monkeypatch):
    from blade_agent.server.routes import _ops_cache

    clock = [0.0]
    monkeypatch.setattr(_ops_cache, "monotonic", lambda: clock[0])
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    seed(store)
    monkeypatch.setattr(admin_ops, "_store", lambda: store)
    first = admin_ops.tasks(start=None, end=None)
    cache = admin_ops._result_cache(store)
    # A second worker has its own cache but reads the same database revision.
    second_cache = _ops_cache.OpsResultCache()
    monkeypatch.setattr(admin_ops, "_result_cache", lambda _: second_cache)
    assert admin_ops.tasks(start=None, end=None) == first
    with store._sessionmaker() as db:
        tag = db.scalar(sa.select(OpsTag))
        tag.name = "新任务名称"
        db.commit()
    assert admin_ops.tasks(start=None, end=None)["items"][0]["name"] == "新任务名称"
    monkeypatch.setattr(admin_ops, "_result_cache", lambda _: cache)
    assert admin_ops.tasks(start=None, end=None)["items"][0]["name"] == "新任务名称"
    # Completing a batch in another worker makes new results visible immediately.
    with store._sessionmaker() as db:
        tag = db.scalar(sa.select(OpsTag))
        db.add(OpsSessionTag(batch_id="b3", session_id="new-session", tag_id=tag.id))
        db.get(OpsBatch, "b3").status = "completed"
        db.commit()
    assert admin_ops.tasks(start=None, end=None)["items"][0]["count"] == 14
    # Only session metadata changes may remain stale for the requested six hours.
    details = admin_ops.task_sessions("新任务名称", start=None, end=None)
    with store._sessionmaker() as db:
        db.get(SessionRow, "s0000").intent = "修改后的标题"
        db.commit()
    clock[0] = _ops_cache.TTL_SECONDS - 1
    assert admin_ops.task_sessions("新任务名称", start=None, end=None) == details
    clock[0] = _ops_cache.TTL_SECONDS
    assert admin_ops.task_sessions("新任务名称", start=None, end=None)["items"][0]["title"] == "修改后的标题"


def test_overview_run_status_stays_live_with_cached_coverage(tmp_path, monkeypatch):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    seed(store)
    monkeypatch.setattr(admin_ops, "_store", lambda: store)
    assert admin_ops.overview(start=None, end=None)["latest_run"]["status"] == "running"
    with store._sessionmaker() as db:
        db.get(OpsBatch, "b3").status = "failed"
        db.commit()
    assert admin_ops.overview(start=None, end=None)["latest_run"]["status"] == "failed"
