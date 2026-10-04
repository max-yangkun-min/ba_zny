"""HTTP 集成测试：PATCH /api/sessions/{id}/pin 与 GET /api/sessions?q=..."""

from __future__ import annotations

import pytest

import json
from pathlib import Path

from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from auth_test_utils import get_current_auth_harness


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
    return TestClient(app)


def _ensure_user(user_id: str = "u1", username: str | None = None) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, username or f"user-{user_id}")


def _create_session(intent: str, user_id: str = "u1") -> str:
    _ensure_user(user_id)
    engine = get_engine()
    return engine.create_session(intent, user_id=user_id)


def _write_history(workspace: Path, session_id: str, *messages: tuple[str, str]) -> None:
    history_dir = workspace / session_id / ".blade" / "history"
    history_dir.mkdir(parents=True, exist_ok=True)
    path = history_dir / "session.jsonl"
    lines = [json.dumps({"kind": "session_header", "id": session_id})]
    for role, text in messages:
        lines.append(
            json.dumps({"kind": "message", "message": {"role": role, "content": text}})
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def test_pin_session_round_trip(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id = _create_session("demo")

    response = client.patch(
        f"/api/sessions/{session_id}/pin",
        json={"pinned": True},
        headers=_auth(),
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["is_pinned"] is True
    assert payload["pinned_at"]

    response = client.patch(
        f"/api/sessions/{session_id}/pin",
        json={"pinned": False},
        headers=_auth(),
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["is_pinned"] is False
    assert payload["pinned_at"] is None


def test_pin_session_rejects_non_owner(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    session_id = _create_session("demo", user_id="u-owner")

    response = client.patch(
        f"/api/sessions/{session_id}/pin",
        json={"pinned": True},
        headers=_auth("u-stranger"),
    )
    assert response.status_code == 403
