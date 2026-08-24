from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace, skills_path=skills))


def _ensure_user(user_id: str) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _create_session(client: TestClient, user_id: str = "u1") -> str:
    response = client.post(
        "/api/sessions",
        headers=_auth(user_id),
        json={"intent": "share demo"},
    )
    assert response.status_code == 200
    return str(response.json()["session_id"])


def _append_demo_history(session_id: str) -> None:
    engine = get_engine()
    history = engine.session_manager.history_store(session_id)
    history.append(
        {
            "kind": "context",
            "loop_name": "root",
            "source": {
                "kind": "skill-catalog",
                "form": "instructions",
                "key": "available-skills",
                "version": 1,
            },
            "message": {
                "role": "user",
                "content": "<available_skills>private-skill</available_skills>",
            },
            "data": {
                "contribution_name": "skill-catalog",
                "order": 200,
                "action": "published",
                "revision": "sha256:skills",
                "display": {"title": "可用能力", "sources": []},
            },
        }
    )
    history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "hello"},
        }
    )
    history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "world"},
        }
    )
    secret_file = engine.session_manager.user_workspace(session_id) / "secret.txt"
    secret_file.write_text("workspace secret", encoding="utf-8")


def test_share_routes_not_registered_when_disabled(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("BLADE_PUBLIC_SHARING", raising=False)
    client = _make_client(tmp_path)
    session_id = _create_session(client)

    response = client.post(
        f"/api/sessions/{session_id}/share",
        headers=_auth(),
        json={},
    )

    assert response.status_code == 404


def test_create_and_read_share_without_auth(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("BLADE_PUBLIC_SHARING", "true")
    client = _make_client(tmp_path)
    session_id = _create_session(client)
    _append_demo_history(session_id)

    create_response = client.post(
        f"/api/sessions/{session_id}/share",
        headers=_auth(),
        json={},
    )
    assert create_response.status_code == 200
    payload = create_response.json()
    assert payload["url"] == f"/share/{payload['token']}"

    public_response = client.get(f"/api/share/{payload['token']}")

    assert public_response.status_code == 200
    entries = public_response.json()
    assert [entry["message"]["role"] for entry in entries if "message" in entry] == [
        "user",
        "assistant",
    ]
    assert [entry["kind"] for entry in entries] == ["context", "message", "message"]
    raw_response = public_response.text
    assert "private-skill" not in raw_response
    assert "workspace secret" not in raw_response
    assert "secret.txt" not in raw_response


def test_share_revoke_returns_gone(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("BLADE_PUBLIC_SHARING", "true")
    client = _make_client(tmp_path)
    session_id = _create_session(client)

    create_response = client.post(
        f"/api/sessions/{session_id}/share",
        headers=_auth(),
        json={},
    )
    token = create_response.json()["token"]

    revoke_response = client.delete(
        f"/api/sessions/{session_id}/share/{token}",
        headers=_auth(),
    )
    assert revoke_response.status_code == 200

    public_response = client.get(f"/api/share/{token}")
    assert public_response.status_code == 410


def test_expired_share_returns_gone(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("BLADE_PUBLIC_SHARING", "true")
    client = _make_client(tmp_path)
    session_id = _create_session(client)
    token = get_engine().session_manager.index.create_share(
        session_id,
        "u1",
        ttl_seconds=-1,
    )

    public_response = client.get(f"/api/share/{token}")

    assert public_response.status_code == 410


def test_intruder_cannot_create_or_revoke_share(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("BLADE_PUBLIC_SHARING", "true")
    client = _make_client(tmp_path)
    session_id = _create_session(client, "owner")

    create_response = client.post(
        f"/api/sessions/{session_id}/share",
        headers=_auth("intruder"),
        json={},
    )
    assert create_response.status_code == 403

    token = get_engine().session_manager.index.create_share(session_id, "owner")
    revoke_response = client.delete(
        f"/api/sessions/{session_id}/share/{token}",
        headers=_auth("intruder"),
    )
    assert revoke_response.status_code == 403
