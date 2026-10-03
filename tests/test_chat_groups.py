from __future__ import annotations

from datetime import datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.routes.sessions import CreateSessionRequest, UpdateSessionRequest


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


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


def test_chat_group_crud(tmp_path: Path) -> None:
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

    renamed = client.patch(
        f"/api/chat-groups/{group_id}", headers=headers, json={"name": "市场部"}
    )
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "市场部"
    assert client.get("/api/chat-groups", headers=headers).json()[0]["name"] == "市场部"

    deleted = client.delete(f"/api/chat-groups/{group_id}", headers=headers)
    assert deleted.status_code == 200
    assert client.get("/api/chat-groups", headers=headers).json() == []


def test_legacy_chat_projects_route_is_gone(tmp_path: Path) -> None:
    """旧路由别名已清理：它不再注册，因此是 404 而不是另一条可用路径。"""
    client = _make_client(tmp_path)
    headers = _auth()

    assert client.get("/api/chat-projects", headers=headers).status_code == 404
    assert client.post(
        "/api/chat-projects", headers=headers, json={"name": "市场"}
    ).status_code == 404
    assert client.delete("/api/chat-projects/grp-1", headers=headers).status_code == 404


def test_session_requests_reject_legacy_chat_project_id() -> None:
    """旧字段名已清理：请求里带它会被 extra=forbid 挡下来，不会静默写错字段。"""
    with pytest.raises(ValueError):
        CreateSessionRequest(chat_project_id="grp-1")

    with pytest.raises(ValueError):
        UpdateSessionRequest(chat_project_id="grp-2")

    # 新字段名照常可用，语义不变：显式传 null 仍是"移出分组"。
    update = UpdateSessionRequest(chat_group_id=None)
    assert update.chat_group_id is None
    assert "chat_group_id" in update.model_fields_set


def test_session_payload_omits_legacy_chat_project_id(tmp_path: Path) -> None:
    """响应只下发 chat_group_id，不再同值多发一份旧字段名。"""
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
    assert "chat_project_id" not in payload


@pytest.mark.asyncio
async def test_group_delete_finishes_cleanup_after_request_cancellation(monkeypatch):
    import asyncio
    from blade_agent.server.routes import chat_groups

    started, finish = asyncio.Event(), asyncio.Event()
    cleaned = []

    async def delete(group_id, user_id, delete_workspace):
        started.set()
        await finish.wait()
        cleaned.append(group_id)
        return {"deleted": True}

    monkeypatch.setattr(chat_groups, "_delete_chat_group_locked", delete)
    pending = asyncio.create_task(chat_groups.delete_chat_group("group", False, "user"))
    await asyncio.wait_for(started.wait(), 1)
    pending.cancel()
    finish.set()
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert cleaned == ["group"]
    assert not chat_groups._GROUP_DELETE_LOCKS


@pytest.mark.parametrize("initiator", [None, "ui", "sdk"])
def test_chat_group_creation_source_survives_rename(tmp_path: Path, initiator):
    client = _make_client(tmp_path)
    headers = _auth()
    payload = {"name": "来源测试"}
    if initiator is not None:
        payload["initiator"] = initiator
    created = client.post("/api/chat-groups", headers=headers, json=payload)
    assert created.status_code == 200
    expected = initiator or "sdk"
    assert created.json()["initiator"] == expected
    group_id = created.json()["id"]
    renamed = client.patch(f"/api/chat-groups/{group_id}", headers=headers, json={"name": "改名"})
    assert renamed.json()["initiator"] == expected
    assert client.get("/api/chat-groups", headers=headers).json()[0]["initiator"] == expected
