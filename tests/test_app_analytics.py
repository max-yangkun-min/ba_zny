from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.db_models import AppAnalyticsEvent
from blade_agent.server.app import create_app
from blade_agent.server import app_analytics_store as analytics_module
from blade_agent.server.deps import get_analytics_store, get_user_db


def _client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    return TestClient(create_app(workspace=workspace, skills_path=skills))


def _auth(user_id: str) -> dict[str, str]:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _event(app_id: str, event_id: str, visitor_id: str, path: str = "/") -> dict[str, object]:
    return {
        "app_id": app_id,
        "event_id": event_id,
        "type": "page_view",
        "occurred_at": datetime.now(timezone.utc).isoformat(),
        "visitor_id": visitor_id,
        "page": {"path": path, "title": "Dashboard"},
    }


def _batch(events: list[dict[str, object]]) -> dict[str, object]:
    return {"schema": "blade.app_runtime.event.v1", "events": events}


def test_app_identity_is_stable_by_service_key(tmp_path: Path) -> None:
    _client(tmp_path)
    store = get_analytics_store()
    first = store.ensure_app(service_key="app/blade-app-demo", owner_id="owner", name="旧名称")
    second = store.ensure_app(service_key="app/blade-app-demo", owner_id="owner", name="新名称")
    assert first == second
    assert first.startswith("app_")


def test_app_analytics_counts_views_and_unique_visitors(tmp_path: Path) -> None:
    client = _client(tmp_path)
    store = get_analytics_store()
    store.register_app(app_id="app_demo", owner_id="owner", name="Demo")
    events = [
        _event("app_demo", "evt-1", "visitor-a", "/dashboard?secret=hidden"),
        _event("app_demo", "evt-2", "visitor-a", "/dashboard"),
        _event("app_demo", "evt-3", "visitor-b", "/reports"),
    ]
    response = client.post("/api/app-runtime/v1/events", json=_batch(events))
    assert response.status_code == 200
    assert response.json() == {"accepted": 3, "duplicates": 0}

    duplicate = client.post("/api/app-runtime/v1/events", json=_batch([events[0]]))
    assert duplicate.json() == {"accepted": 0, "duplicates": 1}

    summary = client.get(
        "/api/published-apps/app_demo/analytics/summary",
        headers=_auth("owner"),
    )
    assert summary.status_code == 200
    assert summary.json()["period_days"] == 90
    assert summary.json()["page_views"] == 3
    assert summary.json()["visitors"] == 2

    timeseries = client.get(
        "/api/published-apps/app_demo/analytics/timeseries?days=7",
        headers=_auth("owner"),
    )
    assert timeseries.status_code == 200
    assert timeseries.json()["items"][0]["page_views"] == 3
    assert timeseries.json()["items"][0]["visitors"] == 2


def test_cross_app_event_id_conflict_is_rejected(tmp_path: Path) -> None:
    client = _client(tmp_path)
    store = get_analytics_store()
    store.register_app(app_id="app_a", owner_id="owner")
    store.register_app(app_id="app_b", owner_id="owner")
    assert client.post(
        "/api/app-runtime/v1/events",
        json=_batch([_event("app_a", "same-id", "v1")]),
    ).status_code == 200
    conflict = client.post(
        "/api/app-runtime/v1/events",
        json=_batch([_event("app_b", "same-id", "v2")]),
    )
    assert conflict.status_code == 422


def test_payload_size_schema_and_owner_safety(tmp_path: Path) -> None:
    client = _client(tmp_path)
    get_analytics_store().register_app(app_id="app_private", owner_id="owner")
    response = client.get(
        "/api/published-apps/app_private/analytics/summary",
        headers=_auth("intruder"),
    )
    assert response.status_code == 403

    invalid = client.post(
        "/api/app-runtime/v1/events",
        json={"schema": "wrong", "events": [_event("app_private", "evt-invalid", "v")]},
    )
    assert invalid.status_code == 422

    too_large = client.post(
        "/api/app-runtime/v1/events",
        content=b"{" + b" " * (33 * 1024) + b"}",
        headers={"content-type": "application/json"},
    )
    assert too_large.status_code == 413


def test_rate_limit_is_scoped_per_app(tmp_path: Path, monkeypatch) -> None:
    _client(tmp_path)
    store = get_analytics_store()
    store.register_app(app_id="app_rate", owner_id="owner")
    monkeypatch.setattr(analytics_module, "_MAX_EVENTS_PER_MINUTE", 1)
    store.ingest([_event("app_rate", "first", "v")])
    try:
        store.ingest([_event("app_rate", "second", "v")])
    except analytics_module.AnalyticsValidationError as exc:
        assert "rate limit" in str(exc)
    else:
        raise AssertionError("second event should exceed the app rate limit")


def test_cleanup_expired_events(tmp_path: Path) -> None:
    _client(tmp_path)
    store = get_analytics_store()
    store.register_app(app_id="app_cleanup", owner_id="owner")
    store.ingest([_event("app_cleanup", "recent", "v")])
    with store._sessionmaker() as session:  # bounded storage invariant, not public API behavior
        session.add(
            AppAnalyticsEvent(
                event_id="old",
                app_id="app_cleanup",
                event_type="page_view",
                route="/",
                title="",
                visitor_hash="old",
                occurred_at=(datetime.now(timezone.utc) - timedelta(days=91)).isoformat(),
                received_at=datetime.now(timezone.utc).isoformat(),
            )
        )
        session.commit()
    assert store.cleanup_expired() == 1
