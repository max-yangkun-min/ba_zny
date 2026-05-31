from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.prod_solution_store import ProdSolutionStore
from blade_agent.server.routes import prod_solution


def _auth(user_id: str = "user-1") -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _client(tmp_path: Path) -> TestClient:
    db_path = tmp_path / ".sessions.db"
    store = ProdSolutionStore(db_path)
    app = FastAPI()
    app.include_router(prod_solution.router)
    app.dependency_overrides[prod_solution.get_current_auth] = lambda: _auth()
    app.dependency_overrides[prod_solution.get_prod_solution_store] = lambda: store
    return TestClient(app)


def test_prod_solution_crud_and_dag_history(tmp_path: Path) -> None:
    with _client(tmp_path) as client:
        created = client.post(
            "/api/prod_solution",
            json={"name": "市场活动方案", "description": "用于活动执行"},
        )
        assert created.status_code == 200
        body = created.json()
        solution_id = body["id"]
        assert body["current_dag_version"] == 1

        listing = client.get("/api/prod_solution")
        assert listing.status_code == 200
        assert len(listing.json()["items"]) == 1

        current_dag = client.get(f"/api/prod_solution/dag/{solution_id}")
        assert current_dag.status_code == 200
        assert current_dag.json()["version"] == 1

        saved = client.put(
            f"/api/prod_solution/dag/{solution_id}",
            json={
                "base_version": 1,
                "dag": {
                    "nodes": [
                        {"id": "start", "type": "start", "title": "开始", "position": {"x": 0, "y": 0}},
                        {"id": "task", "type": "task", "title": "审批", "position": {"x": 200, "y": 0}},
                        {"id": "end", "type": "end", "title": "结束", "position": {"x": 400, "y": 0}},
                    ],
                    "edges": [
                        {"id": "e1", "source": "start", "target": "task"},
                        {"id": "e2", "source": "task", "target": "end"},
                    ],
                    "viewport": {"x": 0, "y": 0, "zoom": 1},
                },
                "message": "补充审批步骤",
            },
        )
        assert saved.status_code == 200
        assert saved.json()["version"] == 2

        published = client.post(
            f"/api/prod_solution/dag/{solution_id}/publish",
            json={"version": 2, "message": "发布审批流程"},
        )
        assert published.status_code == 200
        assert published.json()["version"] == 3
        assert published.json()["is_published"] is True

        versions = client.get(f"/api/prod_solution/dag/{solution_id}/versions")
        assert versions.status_code == 200
        assert [item["version"] for item in versions.json()["items"]] == [3, 2, 1]

        v2 = client.get(f"/api/prod_solution/dag/{solution_id}/versions/2")
        assert v2.status_code == 200
        assert v2.json()["message"] == "补充审批步骤"

        rollback = client.post(
            f"/api/prod_solution/dag/{solution_id}/rollback",
            json={"from_version": 2, "message": "回退到审批流程"},
        )
        assert rollback.status_code == 200
        assert rollback.json()["version"] == 4
        assert rollback.json()["change_type"] == "rollback"
        assert rollback.json()["rollback_from_version"] == 2


def test_list_prod_solutions_only_returns_current_user_items(tmp_path: Path) -> None:
    db_path = tmp_path / ".sessions.db"
    store = ProdSolutionStore(db_path)
    user_solution = store.create_prod_solution(
        name="我的方案",
        description=None,
        user_id="user-1",
    )
    store.create_prod_solution(
        name="其他人的方案",
        description=None,
        user_id="user-2",
    )
    app = FastAPI()
    app.include_router(prod_solution.router)
    app.dependency_overrides[prod_solution.get_current_auth] = lambda: _auth("user-1")
    app.dependency_overrides[prod_solution.get_prod_solution_store] = lambda: store

    with TestClient(app) as client:
        listing = client.get("/api/prod_solution")

    assert listing.status_code == 200
    assert [item["id"] for item in listing.json()["items"]] == [user_solution["id"]]


def test_prod_solution_mutations_are_scoped_to_owner(tmp_path: Path) -> None:
    db_path = tmp_path / ".sessions.db"
    store = ProdSolutionStore(db_path)
    other_solution = store.create_prod_solution(
        name="其他人的方案",
        description=None,
        user_id="user-2",
        session_id="session-before",
    )
    app = FastAPI()
    app.include_router(prod_solution.router)
    app.dependency_overrides[prod_solution.get_current_auth] = lambda: _auth("user-1")
    app.dependency_overrides[prod_solution.get_prod_solution_store] = lambda: store

    with TestClient(app) as client:
        patched = client.patch(
            f"/api/prod_solution/{other_solution['id']}",
            json={"name": "被篡改的方案"},
        )
        session_updated = client.put(
            f"/api/prod_solution/{other_solution['id']}/session",
            json={"session_id": "session-after"},
        )
        deleted = client.delete(f"/api/prod_solution/{other_solution['id']}")

    assert patched.status_code == 404
    assert session_updated.status_code == 404
    assert deleted.status_code == 404
    unchanged = store.get_prod_solution(other_solution["id"])
    assert unchanged["name"] == "其他人的方案"
    assert unchanged["session_id"] == "session-before"


def test_save_dag_conflict_and_validate(tmp_path: Path) -> None:
    with _client(tmp_path) as client:
        created = client.post("/api/prod_solution", json={"name": "法务审查"})
        solution_id = created.json()["id"]

        conflict = client.put(
            f"/api/prod_solution/dag/{solution_id}",
            json={
                "base_version": 999,
                "dag": {
                    "nodes": [
                        {"id": "start", "type": "start", "title": "开始", "position": {"x": 0, "y": 0}},
                        {"id": "end", "type": "end", "title": "结束", "position": {"x": 200, "y": 0}},
                    ],
                    "edges": [{"id": "e1", "source": "start", "target": "end"}],
                    "viewport": {"x": 0, "y": 0, "zoom": 1},
                },
            },
        )
        assert conflict.status_code == 409

        invalid = client.post(
            f"/api/prod_solution/dag/{solution_id}/validate",
            json={
                "dag": {
                    "nodes": [{"id": "n1", "type": "task", "title": "处理", "position": {"x": 0, "y": 0}}],
                    "edges": [],
                    "viewport": {"x": 0, "y": 0, "zoom": 1},
                }
            },
        )
        assert invalid.status_code == 200
        assert invalid.json()["ok"] is False
        assert len(invalid.json()["errors"]) >= 1


def test_delete_prod_solution(tmp_path: Path) -> None:
    with _client(tmp_path) as client:
        created = client.post("/api/prod_solution", json={"name": "待删除方案"})
        solution_id = created.json()["id"]

        deleted = client.delete(f"/api/prod_solution/{solution_id}")
        assert deleted.status_code == 200
        assert deleted.json() == {"ok": True}

        missing = client.get(f"/api/prod_solution/{solution_id}")
        assert missing.status_code == 404


def test_prod_solution_architecture_history_and_validation(tmp_path: Path) -> None:
    with _client(tmp_path) as client:
        created = client.post(
            "/api/prod_solution",
            json={
                "name": "组织协作拓扑",
                "flow_session_id": "flow-1",
                "architecture_session_id": "architecture-1",
                "architecture_ai_assist": True,
            },
        )
        assert created.status_code == 200
        solution = created.json()
        solution_id = solution["id"]
        assert solution["flow_session_id"] == "flow-1"
        assert solution["architecture_session_id"] == "architecture-1"
        assert solution["current_architecture_version"] == 1

        current = client.get(f"/api/prod_solution/architecture/{solution_id}")
        assert current.status_code == 200
        assert current.json()["nodes"][0]["id"] == "root"

        saved = client.put(
            f"/api/prod_solution/architecture/{solution_id}",
            json={
                "base_version": 1,
                "architecture": {
                    "nodes": [
                        {"id": "root", "name": "组织", "parent_id": None, "dashed_parent_ids": []},
                        {"id": "finance", "name": "财务部", "parent_id": "root", "dashed_parent_ids": ["legal"]},
                        {"id": "legal", "name": "法务部", "parent_id": "root", "dashed_parent_ids": []},
                    ],
                    "viewport": {"x": 0, "y": 0, "zoom": 1},
                },
                "message": "补充部门架构",
            },
        )
        assert saved.status_code == 200
        assert saved.json()["version"] == 2

        invalid = client.post(
            f"/api/prod_solution/architecture/{solution_id}/validate",
            json={
                "architecture": {
                    "nodes": [
                        {"id": "root", "name": "组织", "parent_id": None, "dashed_parent_ids": []},
                        {"id": "finance", "name": "财务部", "parent_id": "missing", "dashed_parent_ids": []},
                        {"id": "legal", "name": "法务部", "parent_id": "root", "dashed_parent_ids": []},
                    ],
                }
            },
        )
        assert invalid.status_code == 200
        assert invalid.json()["ok"] is False

        published = client.post(
            f"/api/prod_solution/architecture/{solution_id}/publish",
            json={"version": 2, "message": "发布组织架构"},
        )
        assert published.status_code == 200
        assert published.json()["version"] == 3
        assert published.json()["is_published"] is True


def test_multica_agent_routes(tmp_path: Path) -> None:
    create_auths: list[AuthenticatedUser | None] = []

    def fake_run_multica_json(args: list[str], *, auth: AuthenticatedUser | None = None):
        if args[:2] == ["runtime", "list"]:
            return [{"id": "rt_1", "name": "Python Runtime"}]
        if args[:2] == ["agent", "list"]:
            return [{"id": "ag_1", "name": "代码审查助手"}]
        if args[:2] == ["agent", "get"]:
            return {"id": args[2], "name": "代码审查助手", "runtime_id": "rt_1"}
        if args[:2] == ["agent", "create"]:
            create_auths.append(auth)
            return {"id": "ag_new", "name": "代码审查助手", "runtime_id": "rt_1"}
        raise AssertionError(f"unexpected args: {args}")

    with patch.object(prod_solution, "_run_multica_json", side_effect=fake_run_multica_json):
        with _client(tmp_path) as client:
            runtimes = client.get("/api/prod_solution/agents/runtimes")
            assert runtimes.status_code == 200
            assert runtimes.json()["items"][0]["id"] == "rt_1"

            agents = client.get("/api/prod_solution/agents")
            assert agents.status_code == 200
            assert agents.json()["items"][0]["id"] == "ag_1"

            detail = client.get("/api/prod_solution/agents/ag_1")
            assert detail.status_code == 200
            assert detail.json()["id"] == "ag_1"

            created = client.post(
                "/api/prod_solution/agents",
                json={
                    "name": "代码审查助手",
                    "runtime_id": "rt_1",
                    "instructions": "你是代码审查智能体",
                    "visibility": "workspace",
                },
            )
            assert created.status_code == 200
            assert created.json()["id"] == "ag_new"
            assert create_auths == [_auth()]


def test_run_multica_json_uses_authenticated_user_token(monkeypatch) -> None:
    class FakePlatformService:
        def __init__(self) -> None:
            self.validated_users: list[tuple[str, str | None, str]] = []
            self.command_user_tokens: list[str | None] = []

        def ensure_user_token_with_validation(
            self,
            *,
            user_id: str,
            email: str | None,
            name: str,
            validate_interval_seconds: int,
        ):
            del validate_interval_seconds
            self.validated_users.append((user_id, email, name))
            return SimpleNamespace(token=f"token-{user_id}"), False

        def run_command_json(self, args: list[str], *, user_token: str | None = None):
            assert args == ["agent", "create", "--output", "json"]
            self.command_user_tokens.append(user_token)
            return {"id": "ag_1"}

    service = FakePlatformService()
    monkeypatch.setattr(prod_solution, "get_agent_platform_service", lambda: service)

    payload = prod_solution._run_multica_json(
        ["agent", "create", "--output", "json"],
        auth=AuthenticatedUser(
            user_id="user-1",
            username="User One",
            avatar_url=None,
            claims={"email": "USER@example.test"},
        ),
    )

    assert payload == {"id": "ag_1"}
    assert service.validated_users == [("user-1", "user@example.test", "User One")]
    assert service.command_user_tokens == ["token-user-1"]
