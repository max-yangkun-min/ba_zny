from __future__ import annotations

import json
from pathlib import Path

import jwt
from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.auth import JWT_ALGORITHM, JWT_SECRET
from blade_agent.server.deps import get_engine, get_user_db


def _make_token(user_id: str = "u1", username: str = "tester") -> str:
    return jwt.encode(
        {"sub": user_id, "username": username},
        JWT_SECRET,
        algorithm=JWT_ALGORITHM,
    )


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    return {"Authorization": f"Bearer {_make_token(user_id)}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def _ensure_user(user_id: str = "u1", username: str | None = None) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.create_oauth_user(username or f"user-{user_id}", user_id=user_id)


def _create_session(user_id: str = "u1") -> tuple[str, Path]:
    _ensure_user(user_id)
    engine = get_engine()
    session_id = engine.create_session("gis-route-test", user_id=user_id)
    workspace = engine.get_session_sandbox(session_id)
    return session_id, workspace


def test_get_gis_state_returns_empty_arrays_when_files_are_missing(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        session_id, _workspace = _create_session()

        response = client.get(f"/api/gis/{session_id}/state", headers=_auth())

    assert response.status_code == 200
    assert response.json() == {"goals": [], "resources": [], "targets": []}

def test_get_gis_state_returns_saved_goals_resources_and_targets(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        session_id, workspace = _create_session()
        gis_dir = workspace / ".agent" / "gis"
        gis_dir.mkdir(parents=True, exist_ok=True)
        goals = [
            {
                "id": "g_demo",
                "title": "占领东部港口",
                "status": "active",
                "priority": 1,
                "created_at": "2026-04-20T10:30:00Z",
                "updated_at": "2026-04-20T10:30:00Z",
            }
        ]
        resources = [
            {
                "id": "r_demo",
                "name": "步兵一营",
                "type": "人力",
                "quantity": 300,
                "unit": "人",
                "created_at": "2026-04-20T10:30:00Z",
                "updated_at": "2026-04-20T10:30:00Z",
            }
        ]
        targets = [
            {
                "id": "t_demo",
                "name": "某机场",
                "location": "杭州东侧",
                "lat": 30.2741,
                "lng": 120.1551,
                "status": "active",
                "priority": 1,
                "created_at": "2026-04-20T10:30:00Z",
                "updated_at": "2026-04-20T10:30:00Z",
            }
        ]
        (gis_dir / "goals.json").write_text(
            json.dumps(goals, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        (gis_dir / "resources.json").write_text(
            json.dumps(resources, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        (gis_dir / "targets.json").write_text(
            json.dumps(targets, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

        response = client.get(f"/api/gis/{session_id}/state", headers=_auth())

    assert response.status_code == 200
    assert response.json() == {"goals": goals, "resources": resources, "targets": targets}


def test_get_gis_state_returns_404_for_unknown_session(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        response = client.get("/api/gis/missing-session/state", headers=_auth())

    assert response.status_code == 404
    assert response.json() == {"detail": "Session not found"}
