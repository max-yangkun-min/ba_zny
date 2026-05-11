"""REST API tests for /api/memories."""

from __future__ import annotations

import os
from pathlib import Path

from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine
from auth_test_utils import get_current_auth_harness


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    old_enable_memory = os.environ.get("ENABLE_MEMORY")
    os.environ["ENABLE_MEMORY"] = "true"
    try:
        app = create_app(workspace=workspace, skills_path=skills)
    finally:
        if old_enable_memory is None:
            os.environ.pop("ENABLE_MEMORY", None)
        else:
            os.environ["ENABLE_MEMORY"] = old_enable_memory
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


class TestListMemories:
    def test_list_returns_items(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        _seed(store)

        resp = client.get("/api/memories", headers=_auth())
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 3
        assert len(data["items"]) == 3

    def test_list_filter_by_type(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        _seed(store)

        resp = client.get("/api/memories?type=feedback", headers=_auth())
        assert resp.status_code == 200
        assert resp.json()["total"] == 2

    def test_list_filter_by_keyword(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        _seed(store)

        resp = client.get("/api/memories?keyword=技能", headers=_auth())
        assert resp.status_code == 200
        assert resp.json()["total"] == 1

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

    def test_list_pagination(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        _seed(store)

        resp = client.get("/api/memories?limit=2&offset=0", headers=_auth())
        data = resp.json()
        assert data["total"] == 3
        assert len(data["items"]) == 2

    def test_list_user_isolation(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        _seed(store, user_id="u1")
        store.add("feedback", "u2的记忆", "s9", user_id="u2")

        resp = client.get("/api/memories", headers=_auth("u1"))
        assert resp.json()["total"] == 3  # only u1's

    def test_list_unauthenticated(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.get("/api/memories")
        assert resp.status_code == 401


class TestGetMemory:
    def test_get_own(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.get(f"/api/memories/{ids[0]}", headers=_auth())
        assert resp.status_code == 200
        assert resp.json()["content"] == "反馈记忆A"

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
    def test_update_content(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"content": "更新后内容"},
            headers=_auth(),
        )
        assert resp.status_code == 200
        assert resp.json()["content"] == "更新后内容"
        assert resp.json()["updated_at"] is not None

    def test_update_type(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"type": "experience"},
            headers=_auth(),
        )
        assert resp.status_code == 200
        assert resp.json()["type"] == "experience"

    def test_update_empty_content_rejected(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"content": ""},
            headers=_auth(),
        )
        assert resp.status_code == 422

    def test_update_too_long_content_rejected(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"content": "x" * 501},
            headers=_auth(),
        )
        assert resp.status_code == 422

    def test_update_invalid_type_rejected(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"type": "invalid_type"},
            headers=_auth(),
        )
        assert resp.status_code == 422

    def test_update_too_long_skill_name_rejected(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.put(
            f"/api/memories/{ids[0]}",
            json={"skill_name": "x" * 256},
            headers=_auth(),
        )
        assert resp.status_code == 422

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


class TestPatchMemory:
    def test_disable(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.patch(
            f"/api/memories/{ids[0]}",
            json={"disabled": True},
            headers=_auth(),
        )
        assert resp.status_code == 200
        assert resp.json()["disabled"] is True

    def test_enable(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)
        store.update(ids[0], user_id="u1", disabled=1)

        resp = client.patch(
            f"/api/memories/{ids[0]}",
            json={"disabled": False},
            headers=_auth(),
        )
        assert resp.status_code == 200
        assert resp.json()["disabled"] is False


class TestDeleteMemory:
    def test_delete_own(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.delete(f"/api/memories/{ids[0]}", headers=_auth())
        assert resp.status_code == 200
        assert resp.json()["ok"] is True

        # Verify gone
        resp2 = client.get(f"/api/memories/{ids[0]}", headers=_auth())
        assert resp2.status_code == 404

    def test_delete_cross_user_404(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store, user_id="u1")

        resp = client.delete(f"/api/memories/{ids[0]}", headers=_auth("u2"))
        assert resp.status_code == 404


class TestBatchOperation:
    def test_batch_delete(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.post(
            "/api/memories/batch",
            json={"action": "delete", "ids": ids[:2]},
            headers=_auth(),
        )
        assert resp.status_code == 200
        assert resp.json()["count"] == 2

    def test_batch_disable(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)

        resp = client.post(
            "/api/memories/batch",
            json={"action": "disable", "ids": ids},
            headers=_auth(),
        )
        assert resp.status_code == 200
        assert resp.json()["count"] == 3

        # Verify all disabled
        resp2 = client.get("/api/memories?status=disabled", headers=_auth())
        assert resp2.json()["total"] == 3

    def test_batch_enable(self, tmp_path: Path):
        client = _make_client(tmp_path)
        store = get_engine().memory_store
        ids = _seed(store)
        store.batch_update_disabled(ids, user_id="u1", disabled=1)

        resp = client.post(
            "/api/memories/batch",
            json={"action": "enable", "ids": ids},
            headers=_auth(),
        )
        assert resp.status_code == 200
        assert resp.json()["count"] == 3

    def test_batch_empty_ids_rejected(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.post(
            "/api/memories/batch",
            json={"action": "delete", "ids": []},
            headers=_auth(),
        )
        assert resp.status_code == 422

    def test_batch_too_many_ids_rejected(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.post(
            "/api/memories/batch",
            json={"action": "delete", "ids": list(range(101))},
            headers=_auth(),
        )
        assert resp.status_code == 422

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
    def test_create_success(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.post(
            "/api/memories",
            json={"content": "PPT 默认使用蓝白配色", "type": "feedback"},
            headers=_auth(),
        )
        assert resp.status_code == 201
        data = resp.json()
        assert data["content"] == "PPT 默认使用蓝白配色"
        assert data["type"] == "feedback"
        assert data["skill_name"] is None
        assert data["source_session"] == "manual"
        assert data["disabled"] is False

        # Confirm it appears in the list for the same user.
        list_resp = client.get("/api/memories", headers=_auth())
        assert list_resp.json()["total"] == 1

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

    def test_create_empty_content_rejected(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.post(
            "/api/memories",
            json={"content": ""},
            headers=_auth(),
        )
        assert resp.status_code == 422

    def test_create_content_too_long_rejected(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.post(
            "/api/memories",
            json={"content": "x" * 501},
            headers=_auth(),
        )
        assert resp.status_code == 422

    def test_create_requires_login(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.post(
            "/api/memories",
            json={"content": "随便写点", "type": "feedback"},
        )
        assert resp.status_code == 401

    def test_create_user_isolation(self, tmp_path: Path):
        client = _make_client(tmp_path)
        client.post(
            "/api/memories",
            json={"content": "u1 的偏好", "type": "feedback"},
            headers=_auth("u1"),
        )
        u2_list = client.get("/api/memories", headers=_auth("u2"))
        assert u2_list.json()["total"] == 0

    def test_created_memory_is_injectable(self, tmp_path: Path):
        client = _make_client(tmp_path)
        resp = client.post(
            "/api/memories",
            json={"content": "可注入测试", "type": "feedback"},
            headers=_auth(),
        )
        assert resp.status_code == 201

        store = get_engine().memory_store
        skill_mems, general_mems = store.list_for_injection(
            user_id="u1", skill_name=None
        )
        all_contents = [m["content"] for m in skill_mems + general_mems]
        assert "可注入测试" in all_contents
