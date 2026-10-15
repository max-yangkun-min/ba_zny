"""daemon 自我升级的检测与下发。"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.routes import daemon as daemon_routes


class FakeRegistry:
    def __init__(self, probe: dict, apply_result: dict | None = None) -> None:
        self.probe = probe
        self.apply_result = apply_result or {"started": True, "old_version": "dev (old)"}
        self.calls: list[tuple[str, dict]] = []

    def is_online(self, instance_id: str) -> bool:
        return True

    async def is_online_async(self, instance_id: str) -> bool:
        return self.is_online(instance_id)

    def get(self, instance_id: str):  # noqa: ANN201
        return object()

    async def send_request(self, instance_id, method, params=None, timeout=120):  # noqa: ANN001
        self.calls.append((method, params or {}))
        result = self.probe if method == "upgrade_probe" else self.apply_result
        return {"ok": True, "result": result}


class FakeStore:
    def __init__(self, user_id: str = "u1") -> None:
        self.user_id = user_id

    def get_instance(self, instance_id: str):  # noqa: ANN201
        from types import SimpleNamespace

        return SimpleNamespace(id=instance_id, user_id=self.user_id, label="mac")


def _client(registry: FakeRegistry, store: FakeStore | None = None) -> TestClient:
    app = FastAPI()
    app.include_router(daemon_routes.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "u1"
    app.dependency_overrides[deps.get_daemon_store] = lambda: store or FakeStore()
    app.dependency_overrides[deps.get_daemon_registry] = lambda: registry
    return TestClient(app)


@pytest.fixture()
def dist_binary(tmp_path: Path, monkeypatch) -> tuple[Path, str]:  # noqa: ANN001
    """伪造服务端 dist 里的二进制。"""
    dist = tmp_path / "dist"
    (dist / "darwin-arm64").mkdir(parents=True)
    binary = dist / "darwin-arm64" / "blade"
    binary.write_bytes(b"SERVER BINARY")
    monkeypatch.setattr(daemon_routes, "_cli_dist_dir", lambda: dist)
    return binary, hashlib.sha256(b"SERVER BINARY").hexdigest()


def _probe(**overrides) -> dict:
    base = {
        "exe": "/Users/kim/.local/bin/blade",
        "checksum": "a" * 64,
        "version": "dev",
        "commit": "abc123",
        "platform": "darwin-arm64",
        "writable": True,
        "running_commands": 0,
        "terminal_sessions": 0,
        "native_sessions": 0,
    }
    base.update(overrides)
    return base


def test_check_reports_mismatch(dist_binary) -> None:
    """比的是哈希不是版本号——dev 构建版本号全是 dev，比不出来。"""
    _, server_sum = dist_binary
    body = _client(FakeRegistry(_probe())).get(
        "/api/daemon/instances/dmi_1/upgrade"
    ).json()
    assert body["available"] is True
    assert body["outdated"] is True
    assert body["available_checksum"] == server_sum


def test_check_reports_same_binary(dist_binary) -> None:
    _, server_sum = dist_binary
    body = _client(FakeRegistry(_probe(checksum=server_sum))).get(
        "/api/daemon/instances/dmi_1/upgrade"
    ).json()
    assert body["outdated"] is False
    assert "已经是" in body["reason"]


def test_check_surfaces_busy_work(dist_binary) -> None:
    """升级要重启进程，正在跑的活会被打断——用户有权先知道。"""
    body = _client(
        FakeRegistry(_probe(running_commands=2, terminal_sessions=1))
    ).get("/api/daemon/instances/dmi_1/upgrade").json()
    assert body["busy"] is True
    assert "2 条命令" in body["busy_reason"]
    assert "1 个终端会话" in body["busy_reason"]
    assert "中断" in body["busy_reason"]


def test_check_reports_unwritable_target(dist_binary) -> None:
    body = _client(FakeRegistry(_probe(writable=False))).get(
        "/api/daemon/instances/dmi_1/upgrade"
    ).json()
    assert body["writable"] is False
    assert "不可写" in body["reason"]


def test_check_without_a_built_binary(tmp_path: Path, monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setattr(daemon_routes, "_cli_dist_dir", lambda: tmp_path / "empty")
    body = _client(FakeRegistry(_probe())).get(
        "/api/daemon/instances/dmi_1/upgrade"
    ).json()
    assert body["available"] is False
    assert "没有为" in body["reason"]


def test_apply_sends_the_server_checksum(dist_binary) -> None:
    """校验和由服务端算好下发，daemon 据此判断下载有没有损坏。"""
    _, server_sum = dist_binary
    registry = FakeRegistry(_probe())
    response = _client(registry).post(
        "/api/daemon/instances/dmi_1/upgrade", json={"force": False}
    )
    assert response.status_code == 200
    method, params = registry.calls[-1]
    assert method == "upgrade_apply"
    assert params["checksum"] == server_sum
    assert params["force"] is False


def test_apply_passes_force_through(dist_binary) -> None:
    registry = FakeRegistry(_probe(running_commands=1))
    _client(registry).post("/api/daemon/instances/dmi_1/upgrade", json={"force": True})
    assert registry.calls[-1][1]["force"] is True


def test_apply_without_a_built_binary(tmp_path: Path, monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setattr(daemon_routes, "_cli_dist_dir", lambda: tmp_path / "empty")
    response = _client(FakeRegistry(_probe())).post(
        "/api/daemon/instances/dmi_1/upgrade", json={}
    )
    assert response.status_code == 404


def test_other_users_instance_is_404(dist_binary) -> None:
    response = _client(FakeRegistry(_probe()), FakeStore(user_id="someone-else")).get(
        "/api/daemon/instances/dmi_1/upgrade"
    )
    assert response.status_code == 404
