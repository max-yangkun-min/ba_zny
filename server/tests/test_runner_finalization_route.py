from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps, service_auth
from blade_agent.server.runner_finalization import create_finalization_router


class _MissingSessionEngine:
    def get_session(self, session_id: str) -> Any:
        return None


@pytest.mark.parametrize("task", [None, "", "followup", "memory"])
def test_finalization_route_accepts_valid_task_values(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, task: str | None
) -> None:
    service_auth.configure(tmp_path)
    token = (tmp_path / ".runner-service-key").read_bytes().hex()
    monkeypatch.setattr(deps, "get_engine", lambda: _MissingSessionEngine())

    app = FastAPI()
    app.include_router(create_finalization_router())
    client = TestClient(app)

    payload: dict[str, Any] = {
        "session_id": "s1",
        "run_id": "r1",
        "run_end": {"run_id": "r1", "status": "completed"},
        "entries": [],
    }
    if task is not None:
        payload["task"] = task

    resp = client.post(
        "/internal/runner/finalization/generate",
        json=payload,
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 200
    assert resp.json() == {}


def test_finalization_route_rejects_unknown_task(tmp_path: Path) -> None:
    service_auth.configure(tmp_path)
    token = (tmp_path / ".runner-service-key").read_bytes().hex()

    app = FastAPI()
    app.include_router(create_finalization_router())
    client = TestClient(app)

    resp = client.post(
        "/internal/runner/finalization/generate",
        json={
            "session_id": "s1",
            "run_id": "r1",
            "task": "bogus",
            "run_end": {"run_id": "r1", "status": "completed"},
            "entries": [],
        },
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 422
