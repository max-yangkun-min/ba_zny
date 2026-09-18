from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.db_models import (
    OpsBatch,
    OpsIssue,
    OpsIssueSession,
    OpsSessionAnalysis,
    OpsSessionTag,
    OpsTag,
)
from blade_agent.host.operations_analytics import OperationsAnalyticsStore
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.routes import admin_ops


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _client(store: OperationsAnalyticsStore, user_db: UserDB, monkeypatch) -> TestClient:
    user_db.grant_admin("admin")
    monkeypatch.setattr(admin_ops, "_store", lambda: store)
    app = FastAPI()
    app.include_router(admin_ops.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth("admin")
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    return TestClient(app)


def _completed_batch(store: OperationsAnalyticsStore) -> OpsBatch:
    batch = store.acquire_batch("manual", "owner")
    assert batch is not None
    store.release_lease(batch.id, "owner", status="completed")
    row = store.get_batch(batch.id)
    assert row is not None
    return row


def test_capability_counts_deduplicate_sessions_across_batches(tmp_path, user_db: UserDB, monkeypatch) -> None:
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    first = _completed_batch(store)
    second = _completed_batch(store)
    with store._sessionmaker() as db:
        for batch in (first, second):
            db.add(
                OpsSessionAnalysis(batch_id=batch.id, session_id="s1", capabilities_json='["能力A"]')
            )
        db.commit()

    body = _client(store, user_db, monkeypatch).get("/api/admin/ops/capabilities").json()

    item = next(row for row in body["items"] if row["name"] == "能力A")
    assert item["count"] == 1
    assert item["session_count"] == 1


def test_merging_tag_reassigns_issue_rows(tmp_path, user_db: UserDB, monkeypatch) -> None:
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    batch = _completed_batch(store)
    with store._sessionmaker() as db:
        source, target = OpsTag(name="旧问题", type="问题"), OpsTag(name="新问题", type="问题")
        db.add_all([source, target])
        db.flush()
        issue = OpsIssue(batch_id=batch.id, tag_id=source.id, description="问题")
        db.add(issue)
        db.flush()
        db.add(OpsIssueSession(issue_id=issue.id, session_id="s1"))
        db.commit()
        source_id, target_id, issue_id = source.id, target.id, issue.id

    response = _client(store, user_db, monkeypatch).post(
        f"/api/admin/ops/tags/{source_id}/merge", json={"target_id": target_id}
    )

    assert response.status_code == 200
    with store._sessionmaker() as db:
        assert db.get(OpsTag, source_id) is None
        assert db.get(OpsIssue, issue_id).tag_id == target_id


def test_merging_tag_into_itself_is_rejected_without_deleting_links(tmp_path, user_db: UserDB, monkeypatch) -> None:
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    batch = _completed_batch(store)
    with store._sessionmaker() as db:
        tag = OpsTag(name="任务", type="task")
        db.add(tag)
        db.flush()
        db.add(OpsSessionTag(batch_id=batch.id, session_id="s1", tag_id=tag.id))
        db.commit()
        tag_id = tag.id

    response = _client(store, user_db, monkeypatch).post(
        f"/api/admin/ops/tags/{tag_id}/merge", json={"target_id": tag_id}
    )

    assert response.status_code == 400
    with store._sessionmaker() as db:
        assert db.get(OpsTag, tag_id) is not None
        assert db.get(OpsSessionTag, (batch.id, "s1", tag_id)) is not None


def test_warm_cache_still_requires_admin(tmp_path, user_db: UserDB, monkeypatch) -> None:
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    client = _client(store, user_db, monkeypatch)
    assert client.get("/api/admin/ops/tasks").status_code == 200
    client.app.dependency_overrides[deps.get_current_auth] = lambda: _auth("other-user")
    assert client.get("/api/admin/ops/tasks").status_code == 403
