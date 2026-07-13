from __future__ import annotations

from pathlib import Path

from blade_agent.server.session_service_routes import (
    SessionServiceRouteStore,
    current_service_url_from_env,
    extract_session_id_from_path,
)


def test_extract_session_id_from_path() -> None:
    assert extract_session_id_from_path("/api/sessions/abc123") == "abc123"
    assert extract_session_id_from_path("/api/sessions/abc123/files/a.txt") == "abc123"
    assert extract_session_id_from_path("/api/session-assets/abc123") is None


def test_current_service_url_from_explicit_env(monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "ba-1:8020/")

    assert current_service_url_from_env() == "http://ba-1:8020"


def test_current_service_url_returns_none_when_unset(monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.delenv("BLADE_AGENT_SERVICE_URL", raising=False)

    assert current_service_url_from_env() is None


def test_session_service_route_store_upserts(tmp_path: Path) -> None:
    store = SessionServiceRouteStore(tmp_path / ".sessions.db")

    store.bind("session-1", "http://ba-1:8020")
    store.bind("session-1", "ba-2:8020")

    target = store.target_for_session("session-1")
    assert target is not None
    assert target.session_id == "session-1"
    assert target.service_url == "http://ba-2:8020"
    assert store.target_for_session("missing") is None
