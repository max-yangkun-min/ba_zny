from __future__ import annotations

import pytest

from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.db_models import AppAnalyticsEvent
from blade_agent.server.app import create_app
from blade_agent.server import app_analytics_store as analytics_module
from blade_agent.server.deps import get_analytics_store, get_user_db


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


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


def test_short_id_is_stable_across_redeploys(tmp_path: Path) -> None:
    """short_id 用在对外访问域名里,一旦分配就固化——同一项目多次发布不能变,
    否则用户拿到的访问地址会失效。"""
    _client(tmp_path)
    store = get_analytics_store()
    store.ensure_app(
        service_key="app/blade-app-demo",
        owner_id="owner",
        service_url="http://127.0.0.1:25010/",
        status="running",
    )
    first = store.get_by_service_key("app/blade-app-demo", "owner")
    assert first is not None and first.short_id
    # 重新发布(端口都可能变),short_id 保持不变
    store.ensure_app(
        service_key="app/blade-app-demo",
        owner_id="owner",
        service_url="http://127.0.0.1:25099/",
        status="running",
    )
    second = store.get_by_service_key("app/blade-app-demo", "owner")
    assert second is not None
    assert second.short_id == first.short_id


def test_ensure_app_omitting_service_url_keeps_existing_value(tmp_path: Path) -> None:
    """不传 service_url 时保持原值不动——比如只想刷新 status/enabled，不该
    连带把已经算好的地址清空。"""
    _client(tmp_path)
    store = get_analytics_store()
    store.ensure_app(
        service_key="app/blade-app-demo", owner_id="owner", service_url="http://127.0.0.1:25010/",
    )
    store.ensure_app(service_key="app/blade-app-demo", owner_id="owner", status="running")
    row = store.get_by_service_key("app/blade-app-demo", "owner")
    assert row is not None
    assert row.service_url == "http://127.0.0.1:25010/"


def test_ensure_app_explicit_none_clears_service_url(tmp_path: Path) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：之前 service_url 参数是
    ``service_url or row.service_url``，显式传 None（比如 mess_mode 下重新
    部署算不出地址，想清掉上一次的旧地址）会被悄悄兜底回旧值——短链代理会
    继续转发到上一次部署、可能已经被别的进程占用的旧端口。"""
    _client(tmp_path)
    store = get_analytics_store()
    store.ensure_app(
        service_key="app/blade-app-demo", owner_id="owner", service_url="http://127.0.0.1:25010/",
    )
    store.ensure_app(service_key="app/blade-app-demo", owner_id="owner", service_url=None)
    row = store.get_by_service_key("app/blade-app-demo", "owner")
    assert row is not None
    assert row.service_url is None


def test_get_app_by_short_id_only_returns_live_apps(tmp_path: Path) -> None:
    _client(tmp_path)
    store = get_analytics_store()
    store.ensure_app(
        service_key="app/blade-app-demo",
        owner_id="owner",
        service_url="http://127.0.0.1:25010/",
        status="running",
    )
    row = store.get_by_service_key("app/blade-app-demo", "owner")
    assert row is not None
    short_id = str(row.short_id)

    hit = store.get_app_by_short_id(short_id)
    assert hit is not None
    assert hit["service_url"] == "http://127.0.0.1:25010/"
    # 任意登录用户可访问,不做归属校验
    assert hit["owner_id"] == "owner"

    # enabled 是统计/展示维度,发布域名反代只看部署状态。
    store.ensure_app(
        service_key="app/blade-app-demo",
        owner_id="owner",
        service_url="http://127.0.0.1:25010/",
        status="running",
        enabled=False,
    )
    assert store.get_app_by_short_id(short_id) is not None

    # 非 running 不再可达。
    store.ensure_app(
        service_key="app/blade-app-demo",
        owner_id="owner",
        service_url="http://127.0.0.1:25010/",
        status="pending",
        enabled=True,
    )
    assert store.get_app_by_short_id(short_id) is None

    # 未知 / 非法 short_id 返回 None
    assert store.get_app_by_short_id("zzzzzzzz") is None
    assert store.get_app_by_short_id("BAD") is None

    # 下线后不再可达
    store.ensure_app(
        service_key="app/blade-app-demo",
        owner_id="owner",
        service_url="http://127.0.0.1:25010/",
        status="running",
    )
    store.mark_deleted(service_key="app/blade-app-demo", owner_id="owner")
    assert store.get_app_by_short_id(short_id) is None


def test_ensure_app_keeps_latest_app_name(tmp_path: Path) -> None:
    """app_name 跟着最新一次调用刷新(Codex review #1729 指出的真问题)：
    app_name 现在恒等于软件工厂项目自己的 name，不再是智能体自选值——项目
    改名后 blade-os 那边的 title 会跟着刷新，这里如果还锁死第一次的值，
    list_apps() 渲染已发布应用列表用的正是这个字段，会导致改名之后卡片
    永远显示旧名字。空字符串不应该把已有值覆盖掉（调用方没传就不该清空）。"""
    _client(tmp_path)
    store = get_analytics_store()
    store.ensure_app(service_key="app/blade-app-demo", owner_id="owner", app_name="旧名字")
    store.ensure_app(service_key="app/blade-app-demo", owner_id="owner", app_name="新名字")
    row = store.get_by_service_key("app/blade-app-demo", "owner")
    assert row is not None
    assert row.app_name == "新名字"

    store.ensure_app(service_key="app/blade-app-demo", owner_id="owner", app_name="")
    row = store.get_by_service_key("app/blade-app-demo", "owner")
    assert row is not None
    assert row.app_name == "新名字"  # 没传新值时不清空已有的


def test_static_analytics_list_route_is_not_shadowed(tmp_path: Path) -> None:
    client = _client(tmp_path)
    get_analytics_store().register_app(app_id="app_list", owner_id="owner", name="Demo")

    response = client.get("/api/published-apps/analytics", headers=_auth("owner"))

    assert response.status_code == 200
    assert response.json()["items"][0]["analytics_app_id"] == "app_list"


def test_deployment_refresh_does_not_change_ingestion_state(tmp_path: Path) -> None:
    _client(tmp_path)
    store = get_analytics_store()
    store.ensure_app(service_key="app/refresh", owner_id="owner", enabled=False)

    store.update_deployment_state(
        service_key="app/refresh",
        owner_id="owner",
        deployment_id="svc-1",
        service_url="http://app.example/",
        status="running",
    )

    row = store.get_by_service_key("app/refresh", "owner")
    assert row is not None
    assert row.enabled is False
    assert row.service_url == "http://app.example/"
    assert row.status == "running"


def test_conditional_delete_does_not_overwrite_newer_deploy_state(tmp_path: Path) -> None:
    _client(tmp_path)
    store = get_analytics_store()
    store.ensure_app(service_key="app/race", owner_id="owner", enabled=False)
    stale = store.list_owned_apps("owner")[0]
    store.ensure_app(
        service_key="app/race", owner_id="owner", status="running", enabled=True,
    )

    marked = store.mark_deleted_if_unchanged(
        service_key="app/race",
        owner_id="owner",
        expected_updated_at=stale["updated_at"],
    )

    row = store.get_by_service_key("app/race", "owner")
    assert marked is False
    assert row is not None
    assert row.enabled is True
    assert row.status == "running"


def test_disable_app_preserves_history_but_rejects_new_events(tmp_path: Path) -> None:
    _client(tmp_path)
    store = get_analytics_store()
    app_id = store.ensure_app(service_key="app/demo", owner_id="owner")
    store.ingest([_event(app_id, "before-disable", "visitor")])

    store.disable_app(service_key="app/demo", owner_id="owner")

    assert store.summary(app_id, "owner")["page_views"] == 1
    try:
        store.ingest([_event(app_id, "after-disable", "visitor")])
    except analytics_module.AnalyticsValidationError as exc:
        assert "unknown analytics app" in str(exc)
    else:
        raise AssertionError("disabled app should reject new events")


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
