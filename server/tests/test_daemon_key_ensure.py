"""daemon key 的 get-or-create 语义。

桌面客户端每次身份确认后取 key 连本机，必须「缺了才补」，绝不能轮换——
generate_key 会作废旧 key 并踢下线该用户所有 daemon，客户端每连一次就把别的
机器全踢掉。这里的核心不变量是：已有 key 原样返回，并发首次创建收敛到同一个。
"""

from __future__ import annotations

from pathlib import Path
from threading import Thread

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.daemon_store import DaemonStore
from blade_agent.server.routes import daemon


def _reset_db_cache() -> None:
    from blade_agent.server import db as db_module

    db_module.dispose_all()


@pytest.fixture()
def store(tmp_path: Path) -> DaemonStore:
    _reset_db_cache()
    return DaemonStore(tmp_path / "sessions.db")


def test_get_or_create_returns_existing_key_without_rotation(store: DaemonStore) -> None:
    existing = store.generate_key("u1")
    assert store.get_or_create_key("u1") == existing
    # 值没变：没有写成新 key
    assert store.get_key("u1") == existing


def test_get_or_create_creates_when_missing(store: DaemonStore) -> None:
    key = store.get_or_create_key("u1")
    assert key.startswith("dk_")
    assert store.get_key("u1") == key
    # 幂等：再取仍是同一个
    assert store.get_or_create_key("u1") == key


def test_get_or_create_fills_revoked_empty_value(store: DaemonStore) -> None:
    store.generate_key("u1")
    store.revoke_key("u1")
    assert store.get_key("u1") == ""
    key = store.get_or_create_key("u1")
    assert key.startswith("dk_")
    assert store.get_key("u1") == key


def test_concurrent_get_or_create_converges_to_one_key(store: DaemonStore) -> None:
    """并发首次创建：多个调用方拿到的必须是同一个 key，不能互相覆盖。"""
    results: list[str] = []
    errors: list[BaseException] = []

    def worker() -> None:
        try:
            results.append(store.get_or_create_key("u1"))
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [Thread(target=worker) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert not errors
    assert len(results) == 8
    assert len(set(results)) == 1
    assert store.get_key("u1") == results[0]


class _EnsureFakeStore:
    """route 层 fake：只实现 /key/ensure 依赖的两个方法，记录是否误触轮换。"""

    def __init__(self, key: str | None) -> None:
        self.key = key
        self.rotated = False

    def get_or_create_key(self, user_id: str) -> str:
        # 复用真实 store 的原子逻辑太绕；这里只验证路由语义：已有就返回，缺了补。
        if not self.key:
            self.key = f"dk_{user_id}"
        return self.key

    def generate_key(self, user_id: str) -> str:
        self.rotated = True
        return f"dk_{user_id}_rotated"


class _EnsureFakeRegistry:
    def __init__(self) -> None:
        self.disconnects = 0

    async def disconnect_user_daemons(self, user_id: str, reason: str) -> None:
        self.disconnects += 1


def test_ensure_key_does_not_rotate_or_disconnect() -> None:
    """客户端取 key 绝不能走轮换路径：那会把用户其它机器全踢下线。"""
    store = _EnsureFakeStore("dk_existing")
    registry = _EnsureFakeRegistry()
    app = FastAPI()
    app.include_router(daemon.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "u1"
    app.dependency_overrides[deps.get_daemon_store] = lambda: store
    app.dependency_overrides[deps.get_daemon_registry] = lambda: registry
    client = TestClient(app)

    response = client.post("/api/daemon/key/ensure")

    assert response.status_code == 200
    assert response.json() == {"key": "dk_existing"}
    assert store.rotated is False
    assert registry.disconnects == 0


def test_ensure_key_creates_when_missing() -> None:
    store = _EnsureFakeStore(None)
    registry = _EnsureFakeRegistry()
    app = FastAPI()
    app.include_router(daemon.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "u1"
    app.dependency_overrides[deps.get_daemon_store] = lambda: store
    app.dependency_overrides[deps.get_daemon_registry] = lambda: registry
    client = TestClient(app)

    response = client.post("/api/daemon/key/ensure")

    assert response.status_code == 200
    assert response.json() == {"key": "dk_u1"}
    assert registry.disconnects == 0
