from __future__ import annotations

from types import SimpleNamespace
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host._engine_helpers import build_sandbox_config
from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.sandbox import SandboxResourceLimits
from blade_agent.host.sandbox.io_limits import SandboxIOLimits
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.routes import admin_sandbox_limits
from blade_agent.server.runtime_sandbox_limits import RuntimeSandboxLimitsStore

DEFAULT_BODY = {
    "persistent_mem_limit": "8g",
    "persistent_storage_size": "8G",
    "temp_mem_limit": "768m",
    "temp_storage_size": "5G",
    "cpu_limit_max_cores": 4.0,
    "pids_limit": 2048,
    "max_active_sessions_per_user": 16,
}


@pytest.mark.parametrize("initial_row", [False, True], ids=["insert-race", "update-race"])
def test_cpu_save_preserves_concurrent_io_change_across_database_sessions(tmp_path, monkeypatch, initial_row):
    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    cpu_db = UserDB(tmp_path / "preferences.db")
    io_db = UserDB(tmp_path / "preferences.db")
    cpu_store, io_store = RuntimeSandboxLimitsStore(cpu_db), RuntimeSandboxLimitsStore(io_db)
    if initial_row:
        cpu_store.save_limits(SandboxResourceLimits())
    snapshot_read, io_saved = Barrier(2), Event()
    compare = cpu_db.compare_and_set_preference
    attempts = []
    def pause_first_compare(user_id, key, expected, value):
        attempts.append(expected)
        if len(attempts) == 1:
            snapshot_read.wait(timeout=5)
            assert io_saved.wait(timeout=5)
        return compare(user_id, key, expected, value)
    monkeypatch.setattr(cpu_db, "compare_and_set_preference", pause_first_compare)
    policy = SandboxIOLimits(daemon_id="new-host", devices=[])
    with ThreadPoolExecutor(max_workers=1) as executor:
        saving = executor.submit(cpu_store.save_limits, SandboxResourceLimits(cpu_limit_max_cores=8), preserve_io=True)
        snapshot_read.wait(timeout=5)
        try:
            io_store.save_limits(SandboxResourceLimits(io_limits=policy))
        finally:
            io_saved.set()
        result = saving.result(timeout=5)
    assert len(attempts) == 2
    assert result.io_limits == policy
    assert io_store.load_limits().io_limits == policy
    assert io_store.load_limits().cpu_limit_max_cores == 8


def test_delayed_engine_apply_does_not_replace_persisted_io_reader(user_db):
    from blade_agent.host import Engine

    store = RuntimeSandboxLimitsStore(user_db)
    stale = SandboxResourceLimits()
    engine = SimpleNamespace(_sandbox_limits=stale)
    Engine.set_sandbox_io_limits_reader(engine, store.load_io_limits)
    latest = SandboxIOLimits(daemon_id="latest-host", devices=[])
    store.save_limits(SandboxResourceLimits(io_limits=latest))
    Engine.apply_sandbox_limits(engine, stale)
    config = build_sandbox_config(
        EngineConfig(), limits=engine._sandbox_limits,
        io_limits_provider=engine._sandbox_io_limits_reader,
    )
    assert config.io_limits_provider() == latest


def test_io_policy_survives_cpu_form_save_and_reaches_runtime(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    engine = _FakeEngine()
    store = RuntimeSandboxLimitsStore(user_db)
    client = _client(user_db=user_db, store=store, engine=engine, user_id="admin")
    policy = {"daemon_id": "host-a", "devices": [{
        "path": "/dev/disk/by-id/sample", "read_bps": 1000, "write_bps": 2000,
        "read_iops": 10, "write_iops": 20,
    }]}
    assert client.put("/api/admin/sandbox-limits", json={**DEFAULT_BODY, "io_limits": policy}).status_code == 200
    response = client.put("/api/admin/sandbox-limits", json={**DEFAULT_BODY, "cpu_limit_max_cores": 8})
    assert response.json()["io_limits"] == policy
    config = build_sandbox_config(EngineConfig(), limits=store.load_limits())
    assert config.io_limits.model_dump(mode="json") == policy
    assert engine.applied[-1].io_limits == config.io_limits
    response = client.put("/api/admin/sandbox-limits", json={**DEFAULT_BODY, "io_limits": None})
    assert response.status_code == 200
    assert store.load_limits().io_limits is None


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


class _FakeEngine(SimpleNamespace):
    def __init__(self) -> None:
        super().__init__(applied=[])

    def apply_sandbox_limits(self, limits: SandboxResourceLimits) -> None:
        self.applied.append(limits)


def _client(
    *,
    user_db: UserDB,
    store: RuntimeSandboxLimitsStore,
    engine: _FakeEngine,
    user_id: str,
) -> TestClient:
    app = FastAPI()
    app.include_router(admin_sandbox_limits.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_engine] = lambda: engine
    app.dependency_overrides[deps.get_runtime_sandbox_limits_store] = lambda: store
    return TestClient(app)


def test_unconfigured_limits_read_back_as_the_built_in_defaults(
    user_db: UserDB,
) -> None:
    user_db.grant_admin("admin")
    client = _client(
        user_db=user_db,
        store=RuntimeSandboxLimitsStore(user_db),
        engine=_FakeEngine(),
        user_id="admin",
    )

    body = client.get("/api/admin/sandbox-limits").json()

    assert {key: body[key] for key in DEFAULT_BODY} == DEFAULT_BODY


def test_saved_limits_reach_the_engine_without_a_restart(user_db: UserDB) -> None:
    """存盘还不够：不装进引擎，管理员改完要重启后端才生效。"""
    user_db.grant_admin("admin")
    engine = _FakeEngine()
    store = RuntimeSandboxLimitsStore(user_db)
    client = _client(user_db=user_db, store=store, engine=engine, user_id="admin")

    response = client.put(
        "/api/admin/sandbox-limits",
        json={**DEFAULT_BODY, "cpu_limit_max_cores": 8, "persistent_mem_limit": "6g", "max_active_sessions_per_user": 3},
    )

    assert response.status_code == 200
    assert engine.applied[-1].cpu_limit_max_cores == 8.0
    assert engine.applied[-1].persistent_mem_limit == "6g"
    # 重启后走的是 store，两条路径必须给出同一个值。
    assert store.load_limits().persistent_mem_limit == "6g"
    assert store.load_limits().max_active_sessions_per_user == 3


def test_saved_limits_flow_into_the_sandbox_config(user_db: UserDB) -> None:
    """管理员配的值要真的落到创建沙盒用的 SandboxConfig 上。"""
    store = RuntimeSandboxLimitsStore(user_db)
    store.save_limits(
        SandboxResourceLimits(
            persistent_mem_limit="6g",
            persistent_storage_size="16G",
            temp_mem_limit="1g",
            temp_storage_size="6G",
            cpu_limit_max_cores=8.0,
            pids_limit=4096,
        )
    )

    config = build_sandbox_config(EngineConfig(), limits=store.load_limits())

    assert config.persistent_mem_limit == "6g"
    assert config.persistent_storage_size == "16G"
    assert config.temp_mem_limit == "1g"
    assert config.temp_storage_size == "6G"
    assert config.cpu_limit_max_cores == 8.0
    assert config.pids_limit == 4096


@pytest.mark.parametrize(
    ("patch", "reason"),
    [
        ({"cpu_limit_max_cores": 0.2}, "cpu-below-one-core"),
        ({"cpu_limit_max_cores": 512}, "cpu-above-ceiling"),
        ({"pids_limit": 4}, "pids-too-low"),
        ({"persistent_mem_limit": "很大"}, "mem-not-a-size"),
        ({"temp_storage_size": ""}, "storage-empty"),
    ],
    ids=lambda value: value if isinstance(value, str) else "",
)
def test_invalid_limits_are_rejected_and_change_nothing(
    user_db: UserDB,
    patch: dict[str, object],
    reason: str,
) -> None:
    del reason
    user_db.grant_admin("admin")
    engine = _FakeEngine()
    store = RuntimeSandboxLimitsStore(user_db)
    client = _client(user_db=user_db, store=store, engine=engine, user_id="admin")

    response = client.put("/api/admin/sandbox-limits", json={**DEFAULT_BODY, **patch})

    assert response.status_code in {400, 422}
    assert engine.applied == []
    assert store.load_limits() == SandboxResourceLimits()


def test_non_admin_cannot_read_or_write_limits(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    engine = _FakeEngine()
    client = _client(
        user_db=user_db,
        store=RuntimeSandboxLimitsStore(user_db),
        engine=engine,
        user_id="someone-else",
    )

    assert client.get("/api/admin/sandbox-limits").status_code == 403
    assert client.put("/api/admin/sandbox-limits", json=DEFAULT_BODY).status_code == 403
    assert engine.applied == []


def test_saving_model_config_does_not_reset_sandbox_limits() -> None:
    """沙盒限制必须独立于 EngineConfig 存放。

    管理员保存模型配置时 apply_model_configs 会整体替换 Engine 的 EngineConfig，
    而替换用的基线是启动时的配置——限制值放在 EngineConfig 上，会在那一刻被静默
    改回默认值，且不会有任何报错。
    """
    from blade_agent.host import Engine

    engine = SimpleNamespace(
        _config=EngineConfig(), _sandbox_limits=SandboxResourceLimits()
    )
    Engine.apply_sandbox_limits(engine, SandboxResourceLimits(cpu_limit_max_cores=8.0))

    # 模拟 apply_model_configs：用启动配置重建的对象整体替换 _config。
    engine._config = EngineConfig()

    assert Engine.sandbox_limits.fget(engine).cpu_limit_max_cores == 8.0


def test_corrupted_saved_limits_fall_back_instead_of_breaking_sandbox_creation(
    user_db: UserDB,
) -> None:
    """这个值在每次创建沙盒的路径上，读失败不能让所有会话都起不来。"""
    from blade_agent.server.auth import PLATFORM_USER_ID
    from blade_agent.server.runtime_sandbox_limits import RUNTIME_SANDBOX_LIMITS_KEY

    user_db.set_preference(PLATFORM_USER_ID, RUNTIME_SANDBOX_LIMITS_KEY, "{ not json")

    assert RuntimeSandboxLimitsStore(user_db).load_limits() == SandboxResourceLimits()
