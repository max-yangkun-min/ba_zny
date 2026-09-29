"""Runner daemon bridge keeps ownership and daemon RPC results intact."""

from __future__ import annotations

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import daemon_forward, deps
from blade_agent.server.daemon_registry import DaemonDisconnected
from blade_agent.server.routes.internal_daemon_call import router


class Store:
    def get_instance(self, daemon_id: str):
        return SimpleNamespace(id=daemon_id, user_id="alice", label="工作电脑")


class Registry:
    def __init__(self) -> None:
        self.calls: list[tuple] = []
        self.offline = False

    async def send_request(self, daemon_id, method, params, timeout):
        self.calls.append((daemon_id, method, params, timeout))
        if self.offline:
            raise DaemonDisconnected("daemon not connected")
        return {"ok": True, "result": {"method": method, "params": params}}


def client_for(user_id: str = "alice") -> tuple[TestClient, Registry]:
    app = FastAPI()
    app.include_router(router)
    registry = Registry()
    app.dependency_overrides[deps.get_current_user_id] = lambda: user_id
    app.dependency_overrides[deps.get_daemon_store] = Store
    app.dependency_overrides[deps.get_daemon_registry] = lambda: registry
    return TestClient(app), registry


def test_daemon_call_forwards_provider_methods_without_changing_results() -> None:
    client, registry = client_for()
    for method in (
        "session_runtime_fence", "init_session", "prepare_execution",
        "execute_command", "cancel_execution", "read_file", "write_file",
        "terminal_session_start", "terminal_session_poll", "terminal_session_stop",
    ):
        params = {"runtime_session_id": "session-1", "path": "note.txt"}
        response = client.post("/internal/daemon/call", json={
            "daemon_id": "device-1", "method": method, "params": params, "timeout": 8,
        })
        assert response.status_code == 200
        assert response.json() == {"result": {"ok": True, "result": {"method": method, "params": params}}}
    assert len(registry.calls) == 10
    assert registry.calls[0] == ("device-1", "session_runtime_fence", params, 8)


def test_daemon_call_rejects_other_users_device() -> None:
    client, registry = client_for("bob")
    response = client.post("/internal/daemon/call", json={
        "daemon_id": "device-1", "method": "execute_command", "params": {},
    })
    assert response.status_code == 404
    assert registry.calls == []


def test_daemon_call_reports_offline_device() -> None:
    client, registry = client_for()
    registry.offline = True
    response = client.post("/internal/daemon/call", json={
        "daemon_id": "device-1", "method": "read_file", "params": {"path": "note.txt"},
    })
    assert response.status_code == 409
    assert "已断开" in response.json()["detail"]


def test_daemon_call_rejects_maintenance_methods() -> None:
    client, registry = client_for()
    response = client.post("/internal/daemon/call", json={
        "daemon_id": "device-1", "method": "upgrade_apply", "params": {},
    })
    assert response.status_code == 400
    assert registry.calls == []


def test_daemon_call_reports_unavailable_worker() -> None:
    client, registry = client_for()

    async def unavailable(*_args, **_kwargs):
        raise daemon_forward.DaemonForwardUnavailable("worker unavailable")

    registry.send_request = unavailable
    response = client.post("/internal/daemon/call", json={
        "daemon_id": "device-1", "method": "read_file", "params": {"path": "note.txt"},
    })
    assert response.status_code == 503
