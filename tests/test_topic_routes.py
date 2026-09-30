from __future__ import annotations

from pathlib import Path

import pytest
import sqlalchemy as sa
from fastapi import HTTPException
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from tests._helpers.app_runtime import offline_maintenance as offline_maintenance


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _client(tmp_path: Path):
    workspace, skills = tmp_path / "workspace", tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    client = TestClient(create_app(workspace=workspace, skills_path=skills))
    for uid in ("a", "b", "v", "outsider"):
        get_user_db().ensure_casdoor_user(uid, f"user-{uid}")
    get_user_db().set_org_ids({"a": "org", "b": "org", "v": "org", "outsider": "other"})
    return client


def _auth(uid="a"):
    token = get_current_auth_harness().issue_token(
        sub=uid, preferred_username=f"user-{uid}"
    )
    return {"Authorization": f"Bearer {token}"}


def _topic(client):
    response = client.post(
        "/api/chat-groups",
        headers=_auth(),
        json={"name": "主题", "instructions": "主题介绍"},
    )
    assert response.status_code == 200, response.text
    group = response.json()
    for uid, role in (("b", "editor"), ("v", "viewer")):
        response = client.post(
            f"/api/chat-groups/{group['id']}/members",
            headers=_auth(),
            json={"user_ids": [uid], "role": role},
        )
        assert response.status_code == 200, response.text
    return group


def test_invites_require_owner_and_same_organization(tmp_path):
    client = _client(tmp_path)
    group = _topic(client)
    base = f"/api/chat-groups/{group['id']}"
    assert (
        client.get("/api/chat-groups", headers=_auth("b")).json()[0]["role"] == "editor"
    )
    assert (
        client.get("/api/chat-groups", headers=_auth("v")).json()[0]["member_count"]
        == 3
    )
    outsider = client.post(
        base + "/members",
        headers=_auth(),
        json={"user_ids": ["outsider"], "role": "editor"},
    )
    assert outsider.status_code == 422, outsider.text
    assert (
        client.post(
            base + "/members",
            headers=_auth("b"),
            json={"user_ids": ["v"], "role": "editor"},
        ).status_code
        == 403
    )
    assert (
        client.patch(
            base + "/members/v", headers=_auth("b"), json={"role": "editor"}
        ).status_code
        == 403
    )
    assert client.delete(base, headers=_auth("b")).status_code == 403
    assert (
        client.patch(
            base, headers=_auth("v"), json={"instructions": "blocked"}
        ).status_code
        == 403
    )
    assert (
        client.patch(
            base, headers=_auth("b"), json={"instructions": "新版介绍"}
        ).status_code
        == 200
    )
    assert (
        client.patch(
            base + "/members/v", headers=_auth(), json={"role": "editor"}
        ).json()["role"]
        == "editor"
    )
    assert client.delete(base + "/members/v", headers=_auth("v")).status_code == 200
    assert client.get(base + "/members", headers=_auth("v")).status_code == 404


def test_shared_topic_sessions_remain_private_and_removed_members_lose_context(
    tmp_path,
):
    client = _client(tmp_path)
    group = _topic(client)
    base = f"/api/chat-groups/{group['id']}"
    own = client.post(
        "/api/sessions",
        headers=_auth("b"),
        json={"chat_group_id": group["id"], "runtime_type": "sandbox"},
    )
    assert own.status_code == 200, own.text
    sid = own.json()["session_id"]
    manager = get_engine().session_manager
    assert manager.group_workspace("b", group["id"]).is_dir()
    assert get_engine()._group_instruction_for_session(sid) == (group["id"], "主题介绍")
    assert client.get(f"/api/sessions/{sid}", headers=_auth()).status_code in (403, 404)
    assert (
        client.get(
            "/api/sessions", headers=_auth(), params={"chat_group_id": group["id"]}
        ).json()["items"]
        == []
    )
    assert (
        client.get("/api/chat-groups", headers=_auth()).json()[0]["session_count"] == 0
    )
    assert (
        client.get("/api/chat-groups", headers=_auth("b")).json()[0]["session_count"]
        == 1
    )
    assert client.delete(base + "/members/b", headers=_auth()).status_code == 200
    assert manager.index.get(sid).chat_group_id is None
    assert get_engine()._group_instruction_for_session(sid) is None
    assert client.get(f"/api/sessions/{sid}", headers=_auth("b")).status_code == 200


@pytest.mark.usefixtures("offline_maintenance")
def test_viewer_can_create_own_session_and_topic_delete_preserves_it(tmp_path):
    client = _client(tmp_path)
    group = _topic(client)
    result = client.post(
        "/api/sessions",
        headers=_auth("v"),
        json={"chat_group_id": group["id"], "runtime_type": "sandbox"},
    )
    assert result.status_code == 200, result.text
    sid = result.json()["session_id"]
    files = get_engine().session_manager.workspace / "topics" / group["id"] / "files"
    files.mkdir(parents=True)
    (files / "demo.txt").write_text("shared")
    assert (
        client.delete(f"/api/chat-groups/{group['id']}", headers=_auth()).status_code
        == 200
    )
    assert get_engine().session_manager.index.get(sid).chat_group_id is None
    assert not files.parent.exists()
    assert client.get(f"/api/sessions/{sid}", headers=_auth("v")).status_code == 200


def test_tasks_permissions_sorting_and_departed_owner(tmp_path):
    client = _client(tmp_path)
    group = _topic(client)
    base = f"/api/chat-groups/{group['id']}/tasks"
    payload = {
        "title": "测试任务",
        "description": "说明",
        "owner_user_id": "b",
        "due_date": "2026-10-01",
    }
    assert client.post(base, headers=_auth("v"), json=payload).status_code == 403
    assert (
        client.post(
            base, headers=_auth("b"), json={**payload, "owner_user_id": "outsider"}
        ).status_code
        == 422
    )
    one = client.post(base, headers=_auth("b"), json=payload).json()
    two = client.post(
        base, headers=_auth(), json={**payload, "title": "任务二", "owner_user_id": "a"}
    ).json()
    assert (one["number"], two["number"]) == (1, 2)
    assert (
        client.patch(
            base + "/" + one["id"], headers=_auth("v"), json={"status": "done"}
        ).status_code
        == 403
    )
    assert (
        client.patch(
            base + "/" + one["id"],
            headers=_auth(),
            json={"status": "done", "due_date": None},
        ).json()["due_date"]
        is None
    )
    assert [task["id"] for task in client.get(base, headers=_auth("v")).json()] == [
        two["id"],
        one["id"],
    ]
    client.delete(f"/api/chat-groups/{group['id']}/members/b", headers=_auth())
    listed = client.get(base, headers=_auth()).json()
    departed = next(task for task in listed if task["id"] == one["id"])
    assert departed["owner_left"] and departed["owner_display_name"] == "已离开"
    assert (
        client.patch(
            base + "/" + one["id"], headers=_auth(), json={"status": "todo"}
        ).status_code
        == 422
    )
    assert (
        client.patch(
            base + "/" + one["id"],
            headers=_auth(),
            json={"status": "todo", "owner_user_id": "a"},
        ).status_code
        == 200
    )
    assert client.delete(base + "/" + one["id"], headers=_auth("v")).status_code == 403
    assert client.delete(base + "/" + one["id"], headers=_auth()).status_code == 200


@pytest.mark.parametrize("path", ["", "/members", "/tasks"])
def test_nonmember_reads_writes_do_not_reveal_topic(tmp_path, path):
    client = _client(tmp_path)
    group = _topic(client)
    base = f"/api/chat-groups/{group['id']}"
    if path:
        assert client.get(base + path, headers=_auth("outsider")).status_code == 404
    else:
        assert (
            client.patch(
                base, headers=_auth("outsider"), json={"name": "blocked"}
            ).status_code
            == 404
        )
        assert client.delete(base, headers=_auth("outsider")).status_code == 404


def test_start_failure_retains_task_and_does_not_retry(tmp_path, monkeypatch):
    from blade_agent.server.routes import _topic_task_bootstrap

    client = _client(tmp_path)
    group = _topic(client)
    calls = []

    async def fail(task, auth, store):
        calls.append(task["id"])
        raise RuntimeError("simulated submission failure")

    monkeypatch.setattr(_topic_task_bootstrap, "start_topic_task", fail)
    base = f"/api/chat-groups/{group['id']}/tasks"
    result = client.post(
        base,
        headers=_auth(),
        json={"title": "处理任务", "owner_user_id": "b", "start_agent": True},
    )
    assert result.status_code == 502
    assert "任务已添加" in result.json()["detail"]["message"]
    saved = client.get(base, headers=_auth()).json()
    assert len(saved) == len(calls) == 1
    assert saved[0]["status"] == "todo" and saved[0]["session_id"] is None


def test_task_input_limits_and_null_semantics():
    from blade_agent.server.routes.topic_tasks import TopicTaskCreate, TopicTaskUpdate

    with pytest.raises(ValueError):
        TopicTaskCreate(title=" ", owner_user_id="a")
    with pytest.raises(ValueError):
        TopicTaskCreate(title="x" * 201, owner_user_id="a")
    with pytest.raises(ValueError):
        TopicTaskCreate(title="valid", description="x" * 4001, owner_user_id="a")
    with pytest.raises(ValueError):
        TopicTaskUpdate(status=None)
    assert TopicTaskUpdate(due_date=None).model_dump(exclude_unset=True) == {
        "due_date": None
    }


@pytest.mark.usefixtures("offline_maintenance")
def test_topic_asset_cleanup_failure_keeps_committed_deletion(
    tmp_path, monkeypatch, caplog
):
    from blade_agent.server.routes import chat_groups

    client = _client(tmp_path)
    group = _topic(client)
    manager = get_engine().session_manager
    sid = get_engine().create_session(
        "私有会话", user_id="b", chat_group_id=group["id"]
    )
    files = get_engine().session_manager.workspace / "topics" / group["id"] / "files"
    files.mkdir(parents=True)
    (files / "report.txt").write_text("shared")
    (files / "removed.txt").write_text("shared")

    def fail(*args):
        (files / "removed.txt").unlink()
        raise OSError("temporary disk failure")

    monkeypatch.setattr(chat_groups, "_remove_topic_assets", fail)
    url = f"/api/chat-groups/{group['id']}"
    response = client.delete(url, headers=_auth())
    assert response.status_code == 200
    assert response.json()["deleted"] is True
    assert get_engine()._chat_group_store.get(group["id"], "a") is None
    assert manager.index.get(sid).chat_group_id is None
    assert client.get(f"/api/sessions/{sid}", headers=_auth("b")).status_code == 200
    assert (files / "report.txt").read_text() == "shared"
    assert "主题已删除，资产目录清理失败，需人工清理" in caplog.text
    assert str(files.parent) in caplog.text
    assert client.get(url + "/members", headers=_auth("b")).status_code == 404


@pytest.mark.parametrize("failure_stage", ["session", "computer"])
@pytest.mark.usefixtures("offline_maintenance")
def test_topic_session_cleanup_failure_preserves_collaborator_bindings(
    tmp_path, monkeypatch, failure_stage
):
    from blade_agent.server.routes import chat_groups, sessions

    client = _client(tmp_path)
    group = _topic(client)
    engine = get_engine()
    owner = engine.create_session("所有者会话", user_id="a", chat_group_id=group["id"])
    collaborators = [
        engine.create_session("私有会话", user_id=uid, chat_group_id=group["id"])
        for uid in ("b", "v")
    ]

    async def fail(session_id, **kwargs):
        assert session_id == owner
        raise HTTPException(503, "session cleanup failed")

    if failure_stage == "session":
        monkeypatch.setattr(sessions, "delete_session_owned", fail)
    else:

        def fail_computer(session_id):
            assert session_id == owner
            raise OSError("computer cleanup failed")

        monkeypatch.setattr(
            chat_groups.get_session_computer_store(), "delete_by_session", fail_computer
        )
    assert client.delete(
        f"/api/chat-groups/{group['id']}", headers=_auth()
    ).status_code == (503 if failure_stage == "session" else 502)
    assert engine._chat_group_store.get(group["id"], "a") is not None
    assert (engine.session_manager.index.get(owner) is not None) == (
        failure_stage == "session"
    )
    for sid in collaborators:
        assert engine.session_manager.index.get(sid).chat_group_id == group["id"]


@pytest.mark.parametrize("deferred", [False, True], ids=["delete-statement", "commit"])
@pytest.mark.usefixtures("offline_maintenance")
def test_topic_database_failure_preserves_assets_and_collaborator_binding(
    tmp_path, deferred
):
    from blade_agent.host.db_models import ChatGroupAssetRow

    client = _client(tmp_path)
    group = _topic(client)
    engine = get_engine()
    manager, groups = engine.session_manager, engine._chat_group_store
    sid = engine.create_session("私有会话", user_id="b", chat_group_id=group["id"])
    history = manager.history_store(sid)
    history.append({"kind": "user", "text": "保留私有历史"})
    entries = history.all_entries()
    private = manager.group_workspace("b", group["id"]) / "private.txt"
    private.write_text("private draft")
    files = manager.workspace / "topics" / group["id"] / "files"
    files.mkdir(parents=True)
    (files / "report.txt").write_text("shared")
    with groups._sessionmaker() as session:
        session.add(
            ChatGroupAssetRow(
                group_id=group["id"],
                path="report.txt",
                size=6,
                sha256="hash",
                submitted_by="b",
                message="",
                updated_at="2026-09-30T00:00:00Z",
            )
        )
        # A real immediate/deferred FK fails at DELETE/COMMIT respectively.
        constraint = "DEFERRABLE INITIALLY DEFERRED" if deferred else ""
        session.execute(
            sa.text(
                "CREATE TABLE topic_delete_guard (group_id TEXT REFERENCES chat_groups(id) "
                + constraint
                + ")"
            )
        )
        session.execute(
            sa.text("INSERT INTO topic_delete_guard (group_id) VALUES (:id)"),
            {"id": group["id"]},
        )
        session.commit()

    url = f"/api/chat-groups/{group['id']}"
    with pytest.raises(sa.exc.IntegrityError):
        client.delete(url, headers=_auth())
    assert groups.get(group["id"], "b") is not None
    assert manager.index.get(sid).chat_group_id == group["id"]
    assert manager.history_store(sid).all_entries() == entries
    assert private.read_text() == "private draft"
    assert (files / "report.txt").read_text() == "shared"
    with groups._sessionmaker() as session:
        assert session.get(ChatGroupAssetRow, (group["id"], "report.txt")) is not None
        session.execute(sa.text("DROP TABLE topic_delete_guard"))
        session.commit()
    assert client.delete(url, headers=_auth()).status_code == 200
    assert manager.index.get(sid).chat_group_id is None
    assert manager.history_store(sid).all_entries() == entries
    assert private.read_text() == "private draft"
    assert not files.exists()


def test_topic_asset_symlink_rejected_before_database_delete(tmp_path):
    client = _client(tmp_path)
    group = _topic(client)
    root = get_engine().session_manager.workspace / "topics"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.txt").write_text("private")
    (root / group["id"]).symlink_to(outside, target_is_directory=True)
    response = client.delete(f"/api/chat-groups/{group['id']}", headers=_auth())
    assert response.status_code == 409
    assert get_engine()._chat_group_store.get(group["id"], "a") is not None
    assert (outside / "keep.txt").read_text() == "private"
