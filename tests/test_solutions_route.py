from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import solutions


def _auth(user_id: str = "user-1") -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


class _FakeSolutionRegistry:
    def __init__(self, source_dir=None) -> None:
        self._source_dir = source_dir or Path("/tmp/builtin/default")

    def list_all(self):
        return [
            SimpleNamespace(
                id="default",
                name="Default",
                version="0.1.0",
                description="Default solution",
                layout_type="default",
                initial_message=None,
                data=None,
                roles=(),
                source_dir=self._source_dir,
            ),
            SimpleNamespace(
                id="skill_editor",
                name="Skill Editor",
                version="0.1.0",
                description="Edit skills",
                layout_type="skill-editor",
                initial_message="请开始引导我创建一个 skill。",
                data=None,
                roles=(),
                source_dir=self._source_dir,
            ),
        ]

    def get(self, solution_id):
        for solution in self.list_all():
            if solution.id == solution_id:
                return solution
        raise KeyError(solution_id)


class _FakeEngine:
    def __init__(self, source_dir=None) -> None:
        self.solution_registry = _FakeSolutionRegistry(source_dir)
        self.user_solutions_root = Path("/tmp/blade-user-solutions")

    def reload_solution_registry(self):
        return self.solution_registry


def test_list_solutions_returns_manifest_subsets(monkeypatch) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth()
    monkeypatch.setattr(solutions, "get_engine", lambda: _FakeEngine())
    monkeypatch.setattr(solutions, "_is_admin", lambda auth: False)
    monkeypatch.setattr(
        solutions,
        "get_user_db",
        lambda: SimpleNamespace(get_biz_role_whitelist=lambda user_id, solution_id: None),
    )

    with TestClient(app) as client:
        response = client.get("/api/solutions")

    assert response.status_code == 200
    assert response.json() == {
        "items": [
            {
                "id": "default",
                "name": "Default",
                "version": "0.1.0",
                "description": "Default solution",
                "layout_type": "default",
                "source": "builtin",
                "initial_message": None,
                "discoverable": True,
                "data": None,
                "roles": [],
            },
            {
                "id": "skill_editor",
                "name": "Skill Editor",
                "version": "0.1.0",
                "description": "Edit skills",
                "layout_type": "skill-editor",
                "source": "builtin",
                "initial_message": "请开始引导我创建一个 skill。",
                "discoverable": True,
                "data": None,
                "roles": [],
            },
        ]
    }


def test_list_solutions_filters_roles_by_current_user(monkeypatch) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth("user-1")

    solution = SimpleNamespace(
        id="product-dev",
        name="产品开发",
        version="0.1.0",
        description="",
        layout_type="default",
        initial_message=None,
        data=None,
        roles=(
            SimpleNamespace(id="frontend", name="前端开发", description=""),
            SimpleNamespace(id="pm", name="产品经理", description=""),
        ),
        source_dir=Path("/tmp/builtin/product-dev"),
    )

    class Engine:
        solution_registry = SimpleNamespace(list_all=lambda: [solution])
        user_solutions_root = Path("/tmp/blade-user-solutions")

        def reload_solution_registry(self):
            return self.solution_registry

    monkeypatch.setattr(
        solutions,
        "get_engine",
        lambda: Engine(),
    )
    monkeypatch.setattr(solutions, "_is_admin", lambda auth: False)
    monkeypatch.setattr(
        solutions,
        "get_user_db",
        lambda: SimpleNamespace(get_biz_role_whitelist=lambda user_id, solution_id: ["frontend"]),
    )

    with TestClient(app) as client:
        response = client.get("/api/solutions")

    assert response.status_code == 200
    assert response.json()["items"][0]["roles"] == [
        {
            "id": "frontend",
            "name": "前端开发",
            "description": "",
            "version": "",
            "layout_type": "default",
            "initial_message": None,
        }
    ]


def test_list_solutions_hides_non_discoverable_solution_from_regular_user(monkeypatch) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth()
    engine = _FakeEngine()
    hidden = engine.solution_registry.list_all()[0]
    hidden.discoverable = False
    engine.solution_registry.list_all = lambda: [hidden]
    monkeypatch.setattr(solutions, "get_engine", lambda: engine)
    monkeypatch.setattr(solutions, "_is_admin", lambda auth: False)

    with TestClient(app) as client:
        response = client.get("/api/solutions")

    assert response.status_code == 200
    assert response.json() == {"items": []}


def test_get_solution_file_reads_current_solution_file(
    monkeypatch, tmp_path
) -> None:
    nav_path = tmp_path / "workspace-nav.json"
    nav_path.write_text(
        '{"version":"1","integrations":{},"groups":[]}', encoding="utf-8"
    )

    app = FastAPI()
    app.include_router(solutions.router)
    monkeypatch.setattr(solutions, "get_engine", lambda: _FakeEngine(tmp_path))

    class Registry(_FakeSolutionRegistry):
        def get(self, solution_id):
            return _FakeEngine(tmp_path).solution_registry.get(solution_id)

    monkeypatch.setattr(
        solutions,
        "get_engine",
        lambda: SimpleNamespace(solution_registry=Registry(tmp_path)),
    )

    with TestClient(app) as client:
        first = client.get("/api/solutions/default/files/workspace-nav.json")
        nav_path.write_text(
            '{"version":"1","integrations":{},"groups":[{"id":"x"}]}', encoding="utf-8"
        )
        second = client.get("/api/solutions/default/files/workspace-nav.json")

    assert first.status_code == 200
    assert first.json()["groups"] == []
    assert second.status_code == 200
    assert second.json()["groups"] == [{"id": "x"}]


def test_get_solution_file_rejects_path_escape(monkeypatch, tmp_path) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    monkeypatch.setattr(solutions, "get_engine", lambda: _FakeEngine(tmp_path))

    with TestClient(app) as client:
        response = client.get("/api/solutions/default/files/%2E%2E%2Fsecret.txt")

    assert response.status_code == 422
