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
    app = create_app(workspace=workspace, skills_path=skills)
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


def test_list_sessions_orders_pinned_first(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _create_session("first")
    second = _create_session("second")
    _create_session("third")
    client.patch(
        f"/api/sessions/{second}/pin", json={"pinned": True}, headers=_auth()
    )

    response = client.get("/api/sessions", params={"limit": 10}, headers=_auth())
    assert response.status_code == 200
    items = response.json()["items"]
    assert items[0]["id"] == second
    assert items[0]["is_pinned"] is True


def test_search_sessions_q_matches_title(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    s1 = _create_session("增值税申报")
    _create_session("无关对话")

    response = client.get(
        "/api/sessions",
        params={"q": "增值税", "limit": 10},
        headers=_auth(),
    )
    assert response.status_code == 200
    body = response.json()
    items = body["items"]
    assert [item["id"] for item in items] == [s1]
    assert "content_match_truncated" in body
    # 标题命中也带 snippet（来自 intent），role 标记为 'title'。
    match = items[0]["match"]
    assert match["field"] == "title"
    assert match["snippet"]["role"] == "title"
    assert "增值税" in match["snippet"]["text"]


def test_search_sessions_q_matches_message_content(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    client = _make_client(tmp_path)
    s1 = _create_session("不相关标题")
    _write_history(
        workspace,
        s1,
        ("user", "请帮我看一下增值税税率"),
    )

    response = client.get(
        "/api/sessions",
        params={"q": "增值税", "limit": 10},
        headers=_auth(),
    )
    assert response.status_code == 200
    items = response.json()["items"]
    assert [item["id"] for item in items] == [s1]
    # 内容命中：match.field == "content"，snippet 含原文片段与 role。
    match = items[0]["match"]
    assert match["field"] == "content"
    assert match["snippet"]["role"] == "user"
    assert "增值税" in match["snippet"]["text"]


def test_search_sessions_q_respects_solution_id_for_title_and_content(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    client = _make_client(tmp_path)
    index = get_engine()._session_manager.index
    index.create("app-title", "关账流程", user_id="u1", solution_id="app-dev")
    index.create("app-content", "其他流程", user_id="u1", solution_id="app-dev")
    index.create("chat-title", "关账流程", user_id="u1", solution_id="general_chat")
    index.create("chat-content", "其他流程", user_id="u1", solution_id="general_chat")
    _write_history(workspace, "app-content", ("user", "请检查关账材料"))
    _write_history(workspace, "chat-content", ("user", "请检查关账材料"))

    response = client.get(
        "/api/sessions",
        params={"q": "关账", "solution_id": "app-dev", "limit": 10},
        headers=_auth(),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["total"] == 2
    assert {item["id"] for item in body["items"]} == {"app-title", "app-content"}


def test_search_sessions_empty_q_falls_back_to_full_list(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _create_session("a")
    _create_session("b")

    response = client.get(
        "/api/sessions",
        params={"q": "   ", "limit": 10},
        headers=_auth(),
    )
    assert response.status_code == 200
    body = response.json()
    # 空白等同于不传 q：返回完整列表，且不带 content_match_truncated 字段。
    assert body["total"] >= 2
    assert "content_match_truncated" not in body
