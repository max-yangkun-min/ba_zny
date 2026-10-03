"""Runner daemon bridge keeps ownership and daemon RPC results intact."""

from __future__ import annotations

import base64
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import daemon_forward, deps, service_auth
from blade_agent.server.daemon_registry import DaemonDisconnected
from blade_agent.server.routes.internal_daemon_call import router


class Store:
    def get_instance(self, daemon_id: str):
        return SimpleNamespace(id=daemon_id, user_id="alice" if daemon_id == "device-1" else "bob", label="工作电脑")


class Registry:
    def __init__(self) -> None:
        self.calls: list[tuple] = []
        self.offline = False

    async def send_request(self, daemon_id, method, params, timeout):
        self.calls.append((daemon_id, method, params, timeout))
        if self.offline:
            raise DaemonDisconnected("daemon not connected")
        return {"ok": True, "result": {"method": method, "params": params}}

    def get(self, _daemon_id):
        return SimpleNamespace(api_url="https://blade.example")


def client_for(user_id: str = "alice", *, session_user: str = "alice", daemon_id: str = "device-1") -> tuple[TestClient, Registry]:
    app = FastAPI()
    app.include_router(router)
    registry = Registry()
    app.dependency_overrides[service_auth.require_service_auth] = lambda: None
    app.dependency_overrides[deps.get_engine] = lambda: SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(user_id=session_user) if session_id == "session-1" else None
    )
    app.dependency_overrides[deps.get_session_runtime_index] = lambda: SimpleNamespace(
        get=lambda session_id: SimpleNamespace(runtime_type="daemon", daemon_id=daemon_id,
                                               session_id=session_id, runtime_generation=7)
    )
    app.dependency_overrides[deps.get_daemon_store] = Store
    app.dependency_overrides[deps.get_daemon_registry] = lambda: registry
    return TestClient(app), registry


def test_daemon_call_forwards_provider_methods_without_changing_results() -> None:
    client, registry = client_for()
    for method in (
        "session_runtime_fence", "init_session", "prepare_execution",
        "execute_command", "cancel_execution", "read_file", "write_file", "read_file_chunk",
        "begin_file_write", "write_file_chunk", "commit_file_write", "abort_file_write",
        "terminal_session_start", "terminal_session_poll", "terminal_session_stop",
    ):
        params = {"runtime_session_id": "session-1", "path": "note.txt"}
        response = client.post("/internal/daemon/call", json={
            "session_id": "session-1", "user_id": "alice", "method": method, "params": params, "timeout": 8,
        })
        assert response.status_code == 200
        expected = {**params, "runtime_generation": 7}
        if method == "execute_command":
            expected["env"] = {"BLADE_API_URL": "https://blade.example"}
        assert response.json() == {"result": {"ok": True, "result": {"method": method, "params": expected}}}
    assert len(registry.calls) == 15
    assert registry.calls[0] == ("device-1", "session_runtime_fence", {**params, "runtime_generation": 7}, 8)


def test_daemon_call_rejects_other_users_device() -> None:
    client, registry = client_for("bob")
    response = client.post("/internal/daemon/call", json={
        "session_id": "session-1", "user_id": "bob", "method": "execute_command", "params": {},
    })
    assert response.status_code == 404
    assert registry.calls == []


def test_daemon_call_reports_offline_device() -> None:
    client, registry = client_for()
    registry.offline = True
    response = client.post("/internal/daemon/call", json={
        "session_id": "session-1", "user_id": "alice", "method": "read_file", "params": {"path": "note.txt"},
    })
    assert response.status_code == 409
    assert "已断开" in response.json()["detail"]


def test_daemon_call_rejects_maintenance_methods() -> None:
    client, registry = client_for()
    response = client.post("/internal/daemon/call", json={
        "session_id": "session-1", "user_id": "alice", "method": "upgrade_apply", "params": {},
    })
    assert response.status_code == 400
    assert registry.calls == []


def test_daemon_call_reports_unavailable_worker() -> None:
    client, registry = client_for()

    async def unavailable(*_args, **_kwargs):
        raise daemon_forward.DaemonForwardUnavailable("worker unavailable")

    registry.send_request = unavailable
    response = client.post("/internal/daemon/call", json={
        "session_id": "session-1", "user_id": "alice", "method": "read_file", "params": {"path": "note.txt"},
    })
    assert response.status_code == 503


def test_daemon_call_rejects_cross_session_params() -> None:
    client, registry = client_for()
    response = client.post("/internal/daemon/call", json={
        "session_id": "session-1", "user_id": "alice", "method": "read_file",
        "params": {"runtime_session_id": "someone-else", "path": "note.txt"},
    })
    assert response.status_code == 403
    assert registry.calls == []


def test_daemon_call_rejects_binding_to_other_users_device() -> None:
    client, registry = client_for(daemon_id="other-device")
    response = client.post("/internal/daemon/call", json={
        "session_id": "session-1", "user_id": "alice", "method": "read_file",
    })
    assert response.status_code == 404
    assert registry.calls == []


def test_daemon_call_file_transfer_preserves_payload_and_uses_bound_generation() -> None:
    client, registry = client_for()
    content = base64.b64encode(b"x" * (256 * 1024)).decode("ascii")
    stages = (
        ("read_file_chunk", {"path": r"C:\work\报告.csv", "offset": 0, "length": 256 * 1024}),
        ("begin_file_write", {"path": r"C:\work\报告.csv", "root": r"C:\work", "agent_access": False,
                              "size": 256 * 1024, "sha256": "a" * 64}),
        ("write_file_chunk", {"write_id": "opaque-id", "offset": 0, "content_base64": content}),
        ("commit_file_write", {"write_id": "opaque-id"}),
        ("abort_file_write", {"write_id": "opaque-id"}),
    )
    for method, params in stages:
        response = client.post("/internal/daemon/call", json={
            "session_id": "session-1", "user_id": "alice", "method": method,
            "params": {**params, "runtime_generation": 999}, "timeout": 8,
        })
        assert response.status_code == 200
        expected = {**params, "runtime_session_id": "session-1", "runtime_generation": 7}
        assert registry.calls[-1] == ("device-1", method, expected, 8)
        assert response.json() == {"result": {"ok": True, "result": {"method": method, "params": expected}}}


def test_daemon_call_file_transfer_rejects_cross_session_scope() -> None:
    client, registry = client_for()
    for method in ("read_file_chunk", "begin_file_write", "write_file_chunk", "commit_file_write", "abort_file_write"):
        response = client.post("/internal/daemon/call", json={
            "session_id": "session-1", "user_id": "alice", "method": method,
            "params": {"runtime_session_id": "another-session", "write_id": "opaque-id"},
        })
        assert response.status_code == 403
    assert registry.calls == []


def test_pdf_chunk_call_preserves_ownership_and_runtime_generation() -> None:
    client, registry = client_for()
    response = client.post("/internal/daemon/call", json={
        "session_id": "session-1", "user_id": "alice", "method": "read_file_chunk",
        "params": {"path": r"C:\Users\alice\large.pdf", "offset": 0, "length": 262144, "agent_access": True},
    })
    assert response.status_code == 200
    params = registry.calls[0][2]
    assert params["runtime_session_id"] == "session-1"
    assert params["runtime_generation"] == 7
    assert params["path"] == r"C:\Users\alice\large.pdf"
    for user, device in (("bob", "device-1"), ("alice", "other-device")):
        client, registry = client_for(daemon_id=device)
        denied = client.post("/internal/daemon/call", json={
            "session_id": "session-1", "user_id": user, "method": "read_file_chunk",
            "params": {"path": "/private/file.pdf", "offset": 0, "length": 262144, "agent_access": True},
        })
        assert denied.status_code == 404
        assert registry.calls == []
