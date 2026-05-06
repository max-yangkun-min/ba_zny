from __future__ import annotations

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server.routes import solutions


class _FakeSolutionRegistry:
    def list_all(self):
        return [
            SimpleNamespace(
                id="default",
                name="Default",
                version="0.1.0",
                description="Default solution",
                layout_type="default",
                initial_message=None,
            ),
            SimpleNamespace(
                id="skill_editor",
                name="Skill Editor",
                version="0.1.0",
                description="Edit skills",
                layout_type="skill-editor",
                initial_message="请开始引导我创建一个 skill。",
            ),
        ]


class _FakeEngine:
    def __init__(self) -> None:
        self._solution_registry = _FakeSolutionRegistry()


def test_list_solutions_returns_manifest_subsets(monkeypatch) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    monkeypatch.setattr(solutions, "get_engine", lambda: _FakeEngine())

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
                "initial_message": None,
            },
            {
                "id": "skill_editor",
                "name": "Skill Editor",
                "version": "0.1.0",
                "description": "Edit skills",
                "layout_type": "skill-editor",
                "initial_message": "请开始引导我创建一个 skill。",
            },
        ]
    }
