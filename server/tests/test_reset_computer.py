from __future__ import annotations

from dataclasses import dataclass, field

import pytest

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.sandbox.docker import ResetResult
from blade_agent.server import deps
from blade_agent.server.routes import user_preferences


@dataclass
class DummyEngine:
    result: ResetResult
    user_ids: list[str]

    async def reset_user_computer(self, user_id: str, *, release_port_block) -> ResetResult:
        self.user_ids.append(user_id)
        if self.result.success:
            release_port_block(user_id)
        return self.result


@dataclass
class DummyPortPool:
    released: list[str] = field(default_factory=list)

    def release_user_block(self, user_id: str) -> int:
        self.released.append(user_id)
        return 10


@pytest.fixture(autouse=True)
def port_pool(monkeypatch: pytest.MonkeyPatch) -> DummyPortPool:
    pool = DummyPortPool()
    monkeypatch.setattr(deps, "get_sandbox_port_pool", lambda: pool)
    return pool


def _client(engine: DummyEngine) -> TestClient:
    app = FastAPI()
    app.include_router(user_preferences.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    app.dependency_overrides[deps.get_engine] = lambda: engine
    return TestClient(app)


def test_reset_computer_returns_stats(port_pool: DummyPortPool) -> None:
    engine = DummyEngine(
        result=ResetResult(
            success=True,
            removed_containers=2,
            removed_volume=True,
            cleared_memo=0,
        ),
        user_ids=[],
    )
    client = _client(engine)

    response = client.post("/api/users/me/reset-computer")

    assert response.status_code == 200
    assert response.json() == {
        "removed_containers": 2,
        "removed_volume": True,
        "cleared_memo": 0,
    }
    assert engine.user_ids == ["user-1"]
    assert port_pool.released == ["user-1"]


def test_reset_computer_failure_returns_409(port_pool: DummyPortPool) -> None:
    engine = DummyEngine(
        result=ResetResult(success=False, error_msg="volume is still in use"),
        user_ids=[],
    )
    client = _client(engine)

    response = client.post("/api/users/me/reset-computer")

    assert response.status_code == 409
    assert response.json()["detail"] == "volume is still in use"
    assert port_pool.released == []
