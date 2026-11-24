"""REST API tests for /api/memories."""

from __future__ import annotations

import pytest
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient
from sqlalchemy import text

from blade_agent.host.db import get_engine as get_db_engine
from blade_agent.host.solutions import BuiltinSolutionRef, HubSolutionRef
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db
from auth_test_utils import get_current_auth_harness


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(
        workspace=workspace,

    )
    return TestClient(app)


def _auth(user_id: str = "u1") -> dict[str, str]:
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _seed(store, user_id: str = "u1") -> list[int]:
    """Seed a few memories and return their ids."""
    ids = []
    ids.append(store.add("feedback", "反馈记忆A", "s1", user_id=user_id))
    ids.append(store.add("experience", "经验记忆B", "s2", user_id=user_id))
    ids.append(store.add("feedback", "技能反馈C", "s3", user_id=user_id, skill_name="skillX"))
    return ids


def _install_solution_with_roles() -> None:
    solution = SimpleNamespace(
        id="app-dev",
        ref=BuiltinSolutionRef(name="app-dev"),
        roles=(
            SimpleNamespace(id="frontend", name="前端开发", description=""),
            SimpleNamespace(id="pm", name="产品经理", description=""),
        ),
    )

    def get_solution(solution_id: str):
        if solution_id == solution.id:
            return solution
        raise KeyError(solution_id)

    engine = get_engine()
    engine._solution_registry = SimpleNamespace(get=get_solution)
    engine.solution_for_new_session = lambda solution_id, **_kwargs: (get_solution(solution_id), True)


class TestListMemories:


    def test_list_keyword_treats_like_wildcards_as_literals(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        store.add("feedback", "预算 100% 完成", "s1", user_id="u1")
        store.add("feedback", "预算 1000 完成", "s2", user_id="u1")

        resp = client.get("/api/memories?keyword=100%25", headers=_auth())
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 1
        assert data["items"][0]["content"] == "预算 100% 完成"


    def test_list_user_isolation(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        _seed(store, user_id="u1")
        store.add("feedback", "u2的记忆", "s9", user_id="u2")

        resp = client.get("/api/memories", headers=_auth("u1"))
        assert resp.json()["total"] == 3

    def test_list_unauthenticated(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.get("/api/memories")
        assert resp.status_code == 401


class TestGetMemory:

    def test_get_other_user_404(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store, user_id="u1")

        resp = client.get(f"/api/memories/{ids[0]}", headers=_auth("u2"))
        assert resp.status_code == 404

    def test_get_nonexistent_404(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.get("/api/memories/99999", headers=_auth())
        assert resp.status_code == 404


class TestUpdateMemory:


    def test_update_cross_user_404(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store, user_id="u1")

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"content": "hacked"},
            headers=_auth("u2"),
        )
        assert resp.status_code == 404

    def test_update_no_fields_400(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={},
            headers=_auth(),
        )
        assert resp.status_code == 400

    def test_update_ignores_mem0_id_field(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        with get_db_engine(tmp_path / "workspace" / ".sessions.db").begin() as conn:
            conn.execute(
                text("UPDATE memories SET mem0_id = :legacy WHERE id = :id"),
                {"legacy": "old-vector", "id": ids[0]},
            )

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"content": "更新后内容", "mem0_id": "client-supplied"},
            headers=_auth(),
        )

        assert resp.status_code == 200
        assert resp.json()["content"] == "更新后内容"
        assert resp.json()["mem0_id"] == "old-vector"

    def test_update_skill_comment_skill_name_syncs_owner(self, tmp_path: Path):
        client = _make_client(tmp_path)
        created = client.post(
            "/api/memories",
            json={
                "content": "导出 Excel 时表头加粗",
                "type": "experience",
                "skill_name": "excel",
            },
            headers=_auth(),
        )
        memory_id = created.json()["id"]

        resp = client.put(
            f"/api/memories/{memory_id}",
            json={"skill_name": "spreadsheet"},
            headers=_auth(),
        )

        assert resp.status_code == 200
        assert resp.json()["skill_name"] == "spreadsheet"
        assert resp.json()["owner"] == "spreadsheet"

    def test_update_rejects_skill_comment_without_skill_name(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"record_type": "skill_comment"},
            headers=_auth(),
        )

        assert resp.status_code == 400

    def test_update_normalizes_skill_comment_scope_and_owner(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"record_type": "skill_comment", "skill_name": "spreadsheet"},
            headers=_auth(),
        )

        assert resp.status_code == 200
        assert resp.json()["record_type"] == "skill_comment"
        assert resp.json()["scope"] == "skill_comment"
        assert resp.json()["owner"] == "spreadsheet"

    def test_update_rejects_unavailable_biz_role_owner(self, tmp_path: Path):
        client = _make_client(tmp_path)
        _install_solution_with_roles()
        get_user_db().set_biz_role_whitelist("u1", "app-dev", ["frontend"])
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"scope": "biz_role", "owner": "solution:app-dev/biz_role:pm"},
            headers=_auth("u1"),
        )

        assert resp.status_code == 403

    def test_update_rejects_mismatched_user_memory_owner(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"scope": "user", "owner": "other-user"},
            headers=_auth("u1"),
        )

        assert resp.status_code == 400

    def test_update_user_memory_owner_normalizes_to_current_user(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)
        store.update(ids[0], user_id="u1", scope="biz_role", owner="solution:old/biz_role:old")

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"scope": "user"},
            headers=_auth("u1"),
        )

        assert resp.status_code == 200
        assert resp.json()["scope"] == "user"
        assert resp.json()["owner"] == "u1"


class TestDeleteMemory:

    def test_delete_cross_user_404(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store, user_id="u1")

        resp = client.delete(f"/api/memories/{ids[0]}", headers=_auth("u2"))
        assert resp.status_code == 404


class TestBatchOperation:


    def test_batch_cross_user_no_effect(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store, user_id="u1")

        resp = client.post(
            "/api/memories/batch",
            json={"action": "delete", "ids": ids},
            headers=_auth("u2"),
        )
        assert resp.status_code == 200
        assert resp.json()["count"] == 0


class TestCreateMemory:

    def test_create_with_skill(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.post(
            "/api/memories",
            json={
                "content": "导出 Excel 时表头加粗",
                "type": "experience",
                "skill_name": "excel",
            },
            headers=_auth(),
        )
        assert resp.status_code == 201
        assert resp.json()["skill_name"] == "excel"


    def test_create_requires_login(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.post(
            "/api/memories",
            json={"content": "随便写点", "type": "feedback"},
        )
        assert resp.status_code == 401

    def test_create_user_isolation(self, tmp_path: Path):
        client = _make_client(tmp_path)
        created = client.post(
            "/api/memories",
            json={"content": "u1 的偏好", "type": "feedback", "mem0_id": "client-supplied"},
            headers=_auth("u1"),
        )
        assert created.status_code == 201
        assert created.json()["mem0_id"] is None
        u2_list = client.get("/api/memories", headers=_auth("u2"))
        assert u2_list.json()["total"] == 0

    def test_create_rejects_mismatched_user_memory_owner(self, tmp_path: Path):
        client = _make_client(tmp_path)

        resp = client.post(
            "/api/memories",
            json={"content": "用户自己的偏好", "type": "feedback", "scope": "user", "owner": "u2"},
            headers=_auth("u1"),
        )

        assert resp.status_code == 400

    def test_create_user_memory_owner_normalizes_to_current_user(self, tmp_path: Path):
        client = _make_client(tmp_path)

        resp = client.post(
            "/api/memories",
            json={"content": "用户自己的偏好", "type": "feedback", "scope": "user"},
            headers=_auth("u1"),
        )

        assert resp.status_code == 201
        assert resp.json()["scope"] == "user"
        assert resp.json()["owner"] == "u1"


    def test_create_rejects_unavailable_biz_role_owner(self, tmp_path: Path):
        client = _make_client(tmp_path)
        _install_solution_with_roles()
        get_user_db().set_biz_role_whitelist("u1", "app-dev", ["frontend"])

        resp = client.post(
            "/api/memories",
            json={
                "content": "所有产品经理都要使用这条共享规范",
                "type": "feedback",
                "scope": "biz_role",
                "owner": "solution:app-dev/biz_role:pm",
            },
            headers=_auth("u1"),
        )

        assert resp.status_code == 403

    def test_create_accepts_available_biz_role_owner(self, tmp_path: Path):
        client = _make_client(tmp_path)
        _install_solution_with_roles()
        get_user_db().set_biz_role_whitelist("u1", "app-dev", ["frontend"])

        resp = client.post(
            "/api/memories",
            json={
                "content": "前端开发都要先检查移动端布局",
                "type": "feedback",
                "scope": "biz_role",
                "owner": "solution:app-dev/biz_role:frontend",
            },
            headers=_auth("u1"),
        )

        assert resp.status_code == 201
        assert resp.json()["owner"] == "solution:app-dev/biz_role:frontend"

    def test_create_scopes_hub_biz_role_owner_by_registry_coordinate(self, tmp_path: Path):
        client = _make_client(tmp_path)
        solution = SimpleNamespace(
            id="product-dev",
            ref=HubSolutionRef(org="org-a", name="product-dev"),
            roles=(SimpleNamespace(id="frontend"),),
        )
        engine = get_engine()
        engine.solution_for_new_session = lambda _solution_id, **_kwargs: (solution, False)
        engine.release_staged_solution = lambda _solution: None
        get_user_db().set_biz_role_whitelist(
            "u1",
            "org-a/product-dev",
            ["frontend"],
        )

        resp = client.post(
            "/api/memories",
            json={
                "content": "这个组织的前端都要遵守此规范",
                "scope": "biz_role",
                "owner": "solution:org-a/product-dev/biz_role:frontend",
            },
            headers=_auth("u1"),
        )

        assert resp.status_code == 201
        assert resp.json()["owner"] == "solution:org-a/product-dev/biz_role:frontend"


def test_list_memories_includes_shared_role_and_skill_memories(tmp_path: Path) -> None:
    """角色/技能记忆是公共的：别人写的也要能在记忆页看到，只是不可编辑。

    检索侧本来就跨用户召回它们，列表侧却按 user_id 过滤，于是出现"对话里引用了
    历史经验、点进记忆页却是 0 条"。
    """
    client = _make_client(tmp_path)
    store = get_engine().memory_store

    store.add(
        "experience",
        "别人写的角色经验",
        "s-other",
        user_id="u2",
        record_type="memory",
        scope="biz_role",
        owner="solution:app-dev/biz_role:frontend",
    )
    store.add(
        "feedback",
        "别人写的技能备注",
        "s-other",
        user_id="u2",
        skill_name="skillX",
        record_type="skill_comment",
        scope="skill_comment",
        owner="skillX",
    )
    store.add("feedback", "别人的私人记忆", "s-other", user_id="u2")
    own_id = store.add("feedback", "我自己的记忆", "s-mine", user_id="u1")

    resp = client.get("/api/memories", headers=_auth("u1"))
    assert resp.status_code == 200
    body = resp.json()
    contents = {item["content"]: item for item in body["items"]}

    assert "别人写的角色经验" in contents
    assert "别人写的技能备注" in contents
    assert "别人的私人记忆" not in contents
    assert body["total"] == 3

    assert contents["别人写的角色经验"]["editable"] is False
    assert contents["别人写的技能备注"]["editable"] is False
    assert contents["我自己的记忆"]["editable"] is True
    assert contents["我自己的记忆"]["id"] == own_id


class TestSharedMemoryUserOverride:
    """共享记忆（biz_role/skill_comment）不可编辑，但任何看得到的人都能为自己
    单独启停——只影响自己，不改写共享行本身，其他用户不受影响。

    默认规则：写入者自己默认启用；其他人默认**禁用**（opt-in），得自己手动
    开过才生效，共享记忆不会不请自来地影响别人。
    """

    def _seed_shared(self, store, *, owner_user_id: str = "u2") -> int:
        return store.add(
            "experience",
            "团队共享经验",
            "s-other",
            user_id=owner_user_id,
            record_type="memory",
            scope="biz_role",
            owner="solution:app-dev/biz_role:frontend",
        )

    def test_get_shared_memory_by_non_owner_defaults_to_disabled(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        mid = self._seed_shared(store)

        resp = client.get(f"/api/memories/{mid}", headers=_auth("u1"))
        assert resp.status_code == 200
        body = resp.json()
        assert body["editable"] is False
        assert body["can_toggle"] is True
        assert body["disabled"] is True

        owner_body = client.get(f"/api/memories/{mid}", headers=_auth("u2")).json()
        assert owner_body["disabled"] is False

    def test_patch_shared_memory_by_non_owner_opts_in_via_override(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        mid = self._seed_shared(store)

        resp = client.patch(
            f"/api/memories/{mid}", json={"disabled": False}, headers=_auth("u1")
        )
        assert resp.status_code == 200
        assert resp.json()["disabled"] is False

        owner_view = client.get(f"/api/memories/{mid}", headers=_auth("u2")).json()
        assert owner_view["disabled"] is False

        other_view = client.get(f"/api/memories/{mid}", headers=_auth("u3")).json()
        assert other_view["disabled"] is True

        resp2 = client.patch(
            f"/api/memories/{mid}", json={"disabled": True}, headers=_auth("u1")
        )
        assert resp2.json()["disabled"] is True

    def test_patch_private_memory_of_another_user_still_404(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        mid = store.add("feedback", "私有", "s1", user_id="u1")

        resp = client.patch(
            f"/api/memories/{mid}", json={"disabled": True}, headers=_auth("u2")
        )
        assert resp.status_code == 404

    def test_owner_can_still_fully_edit(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        mid = self._seed_shared(store)

        resp = client.patch(
            f"/api/memories/{mid}", json={"disabled": True}, headers=_auth("u2")
        )
        assert resp.status_code == 200
        assert resp.json()["editable"] is True
        assert resp.json()["disabled"] is True

    def test_can_toggle_hidden_for_non_owner_when_author_disabled(self, tmp_path: Path):
        """作者禁用共享行本身后，个人化覆盖救不活它——非所有者不该再看到一个
        点了也没用的启停按钮（见 #1677 review）。"""
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        mid = self._seed_shared(store)

        before = client.get(f"/api/memories/{mid}", headers=_auth("u1")).json()
        assert before["can_toggle"] is True

        client.patch(f"/api/memories/{mid}", json={"disabled": True}, headers=_auth("u2"))

        after = client.get(f"/api/memories/{mid}", headers=_auth("u1")).json()
        assert after["can_toggle"] is False
        assert after["disabled"] is True

        owner_view = client.get(f"/api/memories/{mid}", headers=_auth("u2")).json()
        assert owner_view["can_toggle"] is True

    def test_batch_enable_mix_of_owned_and_shared_opts_in(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        own_id = store.add("feedback", "我的", "s1", user_id="u1")
        store.update(own_id, user_id="u1", disabled=1)
        shared_id = self._seed_shared(store)

        resp = client.post(
            "/api/memories/batch",
            json={"action": "enable", "ids": [own_id, shared_id]},
            headers=_auth("u1"),
        )
        assert resp.status_code == 200
        assert resp.json()["count"] == 2

        assert store.get(own_id, user_id="u1")["disabled"] is False
        assert store.get(shared_id, user_id="u2")["disabled"] is False
        assert client.get(f"/api/memories/{shared_id}", headers=_auth("u1")).json()["disabled"] is False
        assert client.get(f"/api/memories/{shared_id}", headers=_auth("u3")).json()["disabled"] is True


def test_personal_memory_create_edit_toggle_and_delete(tmp_path: Path) -> None:
    """One real HTTP lifecycle replaces separate app/database setup for each field."""
    with _make_client(tmp_path) as client:
        auth = _auth()
        created = client.post(
            "/api/memories",
            json={"content": "PPT 默认使用蓝白配色", "type": "feedback"},
            headers=auth,
        )
        assert created.status_code == 201
        initial = created.json()
        assert initial["content"] == "PPT 默认使用蓝白配色"
        assert initial["type"] == "feedback"
        assert initial["skill_name"] is None
        assert initial["source_session"] == "manual"
        assert initial["disabled"] is False
        memory_id = initial["id"]
        path = f"/api/memories/{memory_id}"
        assert client.get(path, headers=auth).json() == initial
        _, injectable = get_engine().memory_store.list_for_injection(user_id="u1", skill_name=None)
        assert {item["id"] for item in injectable} == {memory_id}

        updated = client.put(path, json={"content": "改用暖色", "type": "experience"}, headers=auth)
        assert updated.status_code == 200
        assert updated.json()["content"] == "改用暖色"
        assert updated.json()["type"] == "experience"
        assert updated.json()["updated_at"] is not None
        disabled = client.patch(path, json={"disabled": True}, headers=auth)
        assert disabled.status_code == 200 and disabled.json()["disabled"] is True
        enabled = client.patch(path, json={"disabled": False}, headers=auth)
        assert enabled.status_code == 200 and enabled.json()["disabled"] is False
        assert enabled.json()["content"] == "改用暖色"
        deleted = client.delete(path, headers=auth)
        assert deleted.status_code == 200 and deleted.json()["ok"] is True
        assert client.get(path, headers=auth).status_code == 404
        assert client.get("/api/memories", headers=auth).json()["total"] == 0


def test_memory_filters_and_batch_lifecycle(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        auth = _auth()
        store = get_engine().memory_store
        ids = _seed(store)
        store.add("feedback", "其他用户的技能反馈", "foreign", user_id="u2")
        page = client.get("/api/memories?limit=2&offset=0", headers=auth).json()
        assert page["total"] == 3 and len(page["items"]) == 2
        filtered = client.get("/api/memories?type=feedback&keyword=技能", headers=auth)
        assert filtered.status_code == 200
        assert filtered.json()["total"] == 1
        assert filtered.json()["items"][0]["id"] == ids[2]

        disabled = client.post("/api/memories/batch", json={"action": "disable", "ids": ids}, headers=auth)
        assert disabled.status_code == 200 and disabled.json()["count"] == 3
        assert client.get("/api/memories?status=disabled", headers=auth).json()["total"] == 3
        enabled = client.post("/api/memories/batch", json={"action": "enable", "ids": ids}, headers=auth)
        assert enabled.status_code == 200 and enabled.json()["count"] == 3
        assert client.get("/api/memories?status=active", headers=auth).json()["total"] == 3
        deleted = client.post("/api/memories/batch", json={"action": "delete", "ids": ids[:2]}, headers=auth)
        assert deleted.status_code == 200 and deleted.json()["count"] == 2
        remaining = client.get("/api/memories", headers=auth).json()
        assert remaining["total"] == 1 and remaining["items"][0]["id"] == ids[2]
        assert store.get(ids[0], user_id="u1") is None
        assert store.get(ids[1], user_id="u1") is None
