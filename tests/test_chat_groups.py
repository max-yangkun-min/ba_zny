from __future__ import annotations

from datetime import datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.routes.sessions import CreateSessionRequest, UpdateSessionRequest


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace, skills_path=skills))


def _auth(user_id: str = "u1") -> dict[str, str]:
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.parametrize("value", ["\x00bad", "\x1fbad"])
def test_chat_group_rejects_control_characters(value):
    from blade_agent.server.routes.chat_groups import ChatGroupCreate

    with pytest.raises(ValueError):
        ChatGroupCreate(name=value)


def test_chat_group_name_is_bounded():
    from blade_agent.server.routes.chat_groups import ChatGroupCreate

    with pytest.raises(ValueError):
        ChatGroupCreate(name="x" * 81)


def test_chat_group_crud_and_legacy_route_alias(tmp_path: Path) -> None:
    """旧名 `/api/chat-projects` 与 `/api/chat-groups` 必须是同一份数据。"""
    client = _make_client(tmp_path)
    headers = _auth()

    created = client.post(
        "/api/chat-groups", headers=headers, json={"name": "市场", "instructions": "只看中文"}
    )
    assert created.status_code == 200
    group_id = created.json()["id"]

    canonical = client.get("/api/chat-groups", headers=headers)
    assert canonical.status_code == 200
    assert canonical.json()[0]["name"] == "市场"

    legacy = client.get("/api/chat-projects", headers=headers)
    assert legacy.status_code == 200
    assert legacy.json()[0]["id"] == group_id

    renamed = client.patch(
        f"/api/chat-projects/{group_id}", headers=headers, json={"name": "市场部"}
    )
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "市场部"
    assert client.get("/api/chat-groups", headers=headers).json()[0]["name"] == "市场部"

    deleted = client.delete(f"/api/chat-groups/{group_id}", headers=headers)
    assert deleted.status_code == 200
    assert client.get("/api/chat-projects", headers=headers).json() == []


def test_session_requests_accept_legacy_chat_project_id() -> None:
    """旧字段名归一到 chat_group_id；显式传旧名等于显式移动到该分组。"""
    create = CreateSessionRequest(chat_project_id="grp-1")
    assert create.chat_group_id == "grp-1"

    update = UpdateSessionRequest(chat_project_id="grp-2")
    assert update.chat_group_id == "grp-2"
    assert "chat_group_id" in update.model_fields_set

    moved_out = UpdateSessionRequest(chat_project_id=None)
    assert moved_out.chat_group_id is None
    assert "chat_group_id" in moved_out.model_fields_set


def test_session_payload_keeps_legacy_chat_project_id(tmp_path: Path) -> None:
    """响应同值下发新旧两个字段名：老 Web/SDK 仍读 chat_project_id。"""
    from blade_agent.host.sessions._index_models import SessionInfo, SessionStatus
    from blade_agent.server.routes.sessions_helpers import _session_to_dict

    _make_client(tmp_path)
    now = datetime.fromisoformat("2026-09-11T00:00:00+00:00")
    info = SessionInfo(
        id="s1",
        intent="intent",
        status=SessionStatus.CREATED,
        created_at=now,
        updated_at=now,
        user_id="u1",
        chat_group_id="grp-1",
    )

    payload = _session_to_dict(info, "u1")

    assert payload["chat_group_id"] == "grp-1"
    assert payload["chat_project_id"] == "grp-1"
