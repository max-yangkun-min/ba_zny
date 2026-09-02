from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.db_models import LlmCallMetric, SessionRow
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.routes import admin_dashboard
from blade_agent.server.admin_dashboard import overview as overview_module


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _client(user_db: UserDB, monkeypatch) -> TestClient:
    user_db.grant_admin("admin")
    monkeypatch.setattr(admin_dashboard, "_sessionmaker", lambda: user_db._sessionmaker)
    app = FastAPI()
    app.include_router(admin_dashboard.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth("admin")
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    return TestClient(app)


def _seed(user_db: UserDB) -> None:
    with user_db._sessionmaker() as session:
        session.add_all(
            [
                SessionRow(
                    id="s-completed",
                    intent="完成",
                    status="completed",
                    created_at="2026-09-01T01:00:00+00:00",
                    updated_at="2026-09-01T02:00:00+00:00",
                    user_id="u1",
                ),
                SessionRow(
                    id="s-failed",
                    intent="失败",
                    status="failed",
                    created_at="2026-09-01T03:00:00+00:00",
                    updated_at="2026-09-01T04:00:00+00:00",
                    user_id="u2",
                ),
                SessionRow(
                    id="s-running",
                    intent="运行",
                    status="running",
                    created_at="2026-08-01T03:00:00+00:00",
                    updated_at="2026-08-01T03:00:00+00:00",
                    user_id="u3",
                ),
                SessionRow(
                    id="s-future",
                    intent="未来",
                    status="failed",
                    created_at="2026-09-03T03:00:00+00:00",
                    updated_at="2026-09-03T04:00:00+00:00",
                    user_id="u4",
                ),
            ]
        )
        session.add_all(
            [
                LlmCallMetric(
                    id="m1",
                    session_id="s-completed",
                    loop_name="root",
                    model="model-a",
                    source="ui",
                    finished_at="2026-09-01T02:30:00+00:00",
                    duration_ms=100,
                ),
                LlmCallMetric(
                    id="m2",
                    session_id="s-failed",
                    loop_name="root",
                    model="model-a",
                    source="ui",
                    finished_at="2026-09-01T04:30:00+00:00",
                    duration_ms=200,
                    error="gateway error",
                ),
                LlmCallMetric(
                    id="m-future",
                    session_id="s-future",
                    loop_name="root",
                    model="model-a",
                    source="ui",
                    finished_at="2026-09-03T04:30:00+00:00",
                ),
            ]
        )
        session.commit()


def test_overview_aggregates_bounded_data_and_has_definitions(
    user_db: UserDB, monkeypatch
) -> None:
    _seed(user_db)
    monkeypatch.setattr(
        overview_module,
        "utc_now",
        lambda: datetime(2026, 9, 2, 12, tzinfo=timezone.utc),
        raising=False,
    )
    # Keep the test independent from the route module's private database accessor.
    monkeypatch.setattr(admin_dashboard, "_sessionmaker", lambda: user_db._sessionmaker)
    client = _client(user_db, monkeypatch)

    response = client.get("/api/admin/dashboard/summary?range=7d")

    assert response.status_code == 200
    body = response.json()
    assert body["degraded"] is False
    assert body["unavailable"] == []
    assert body["data"]["sessions_total"] == 4
    assert body["data"]["sessions_created"] == 2
    assert body["data"]["sessions_created_today"] == 0
    assert body["data"]["sessions_active"] == 1
    assert body["data"]["sessions_completed"] == 1
    assert body["data"]["sessions_failed"] == 1
    assert body["data"]["llm_calls"] == 2
    assert body["data"]["llm_errors"] == 1
    assert body["data"]["active_users"] == 2
    assert body["definitions"]["active_users"]
    assert len(response.content) < 5000


def test_overview_empty_database_uses_zero_and_unknown_semantics(
    user_db: UserDB, monkeypatch
) -> None:
    client = _client(user_db, monkeypatch)

    body = client.get("/api/admin/dashboard/summary?range=today").json()

    assert body["degraded"] is False
    assert body["unavailable"] == []
    assert body["data"]["sessions_total"] == 0
    assert body["data"]["llm_calls"] == 0
    assert body["data"]["llm_error_rate"] is None


def test_overview_requires_admin_and_rejects_unknown_range(
    user_db: UserDB, monkeypatch
) -> None:
    client = _client(user_db, monkeypatch)
    client.app.dependency_overrides[deps.get_current_auth] = lambda: _auth("user")
    assert client.get("/api/admin/dashboard/summary").status_code == 403

    client.app.dependency_overrides[deps.get_current_auth] = lambda: _auth("admin")
    assert client.get("/api/admin/dashboard/summary?range=90d").status_code == 422


def test_overview_degrades_failed_aggregates(monkeypatch, user_db: UserDB) -> None:
    client = _client(user_db, monkeypatch)
    monkeypatch.setattr(
        overview_module,
        "_session_aggregate",
        lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("db unavailable")),
    )

    body = client.get("/api/admin/dashboard/summary").json()

    assert body["degraded"] is True
    assert "sessions_total" in body["unavailable"]
    assert body["data"]["sessions_total"] is None
    assert body["data"]["llm_calls"] == 0


def test_overview_uses_two_aggregate_queries_not_per_session_reads(
    user_db: UserDB, monkeypatch
) -> None:
    _seed(user_db)
    statements: list[str] = []

    @contextmanager
    def recording_sessionmaker():
        with user_db._sessionmaker() as session:

            class RecordingSession:
                def execute(self, statement, *args, **kwargs):
                    statements.append(str(statement))
                    return session.execute(statement, *args, **kwargs)

            yield RecordingSession()

    monkeypatch.setattr(
        overview_module,
        "utc_now",
        lambda: datetime(2026, 9, 2, 12, tzinfo=timezone.utc),
    )
    client = _client(user_db, monkeypatch)
    monkeypatch.setattr(
        admin_dashboard, "_sessionmaker", lambda: recording_sessionmaker
    )
    body = client.get("/api/admin/dashboard/summary").json()

    assert body["degraded"] is False
    assert len(statements) == 2
    assert all("count(" in statement.lower() for statement in statements)
    assert any(
        "finished_at" in statement and "session_id" in statement
        for statement in statements
    )
