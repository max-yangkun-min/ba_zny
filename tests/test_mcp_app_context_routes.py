"""REST surface for MCP App model-context updates."""

from __future__ import annotations

import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.resources.mcp_app_context import (
    MAX_CONTEXT_BYTES,
    MCPAppContextStore,
)
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth
from blade_agent.server.routes import resources as resources_routes

_SOURCE = "c" * 32


def _store(tmp_path: Path) -> MCPAppContextStore:
    state = tmp_path / "state"
    lock = threading.Lock()

    def mutate(_session_id: str, operation):
        with lock:
            return operation()

    return MCPAppContextStore(
        state_dir=lambda session_id: state / session_id,
        mutate_state=mutate,
        card=lambda _session_id, source_id: {
            "sourceId": source_id,
            "plugin": "mock-center",
            "serverAlias": "srv",
        },
    )


def _client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> TestClient:
    store = _store(tmp_path)
    engine = SimpleNamespace(mcp_app_context=store)
    monkeypatch.setattr(resources_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        resources_routes, "_get_owned_session", lambda *_args, **_kwargs: None
    )
    app = FastAPI()
    app.include_router(resources_routes.router)
    app.dependency_overrides[get_current_auth] = lambda: AuthenticatedUser(
        user_id="u1", username="u1", avatar_url=None
    )
    return TestClient(app)


def test_context_update_is_accepted_and_readable(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    client = _client(monkeypatch, tmp_path)
    path = f"/api/sessions/s1/mcp-apps/{_SOURCE}/context"

    accepted = client.post(
        path,
        json={"request_id": "r1", "expected_revision": None, "content": "v1"},
    )
    assert accepted.status_code == 200
    assert accepted.json()["status"] == "accepted"
    revision = accepted.json()["revision"]

    fetched = client.get(path)
    assert fetched.status_code == 200
    assert fetched.json() == {
        "revision": revision,
        "content": "v1",
        "plugin": "mock-center",
        "server_alias": "srv",
    }


def test_stale_revision_conflicts_and_oversize_is_rejected(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    client = _client(monkeypatch, tmp_path)
    path = f"/api/sessions/s1/mcp-apps/{_SOURCE}/context"
    client.post(
        path, json={"request_id": "r1", "expected_revision": None, "content": "v1"}
    )

    conflict = client.post(
        path,
        json={"request_id": "r2", "expected_revision": "sha256:stale", "content": "v2"},
    )
    assert conflict.status_code == 409

    oversized = client.post(
        path,
        json={
            "request_id": "r3",
            "expected_revision": None,
            "content": "x" * (MAX_CONTEXT_BYTES + 1),
        },
    )
    assert oversized.status_code == 422


def test_unknown_source_is_not_readable(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    client = _client(monkeypatch, tmp_path)
    response = client.get(f"/api/sessions/s1/mcp-apps/{_SOURCE}/context")
    assert response.status_code == 404


def test_unknown_source_update_is_rejected_not_500(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    client = _client(monkeypatch, tmp_path)
    monkeypatch.setattr(
        resources_routes,
        "get_engine",
        lambda: SimpleNamespace(
            mcp_app_context=_store_with_missing_card(tmp_path)
        ),
    )

    response = client.post(
        f"/api/sessions/s1/mcp-apps/{_SOURCE}/context",
        json={"request_id": "r1", "expected_revision": None, "content": "v1"},
    )

    assert response.status_code == 422


def _store_with_missing_card(tmp_path: Path) -> MCPAppContextStore:
    def card(_session_id: str, _source_id: str) -> dict[str, object]:
        raise ValueError("卡片不属于当前会话或未留档")

    return MCPAppContextStore(
        state_dir=lambda session_id: tmp_path / "state" / session_id,
        mutate_state=lambda _session_id, operation: operation(),
        card=card,
    )
