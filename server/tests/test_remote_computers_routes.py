"""远程电脑的 REST：列表、详情、启动/停止，以及隔离守卫。"""

from __future__ import annotations

import base64
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.sessions.runtime_index import SessionRuntime
from blade_agent.server import deps
from blade_agent.server.daemon_store import DaemonInstance
from blade_agent.server.routes import remote_computers
from blade_agent.server.session_computer_store import SessionComputerStore

def _now() -> datetime:
    return datetime.now(timezone.utc)


def _ago(**delta) -> datetime:
    """相对"现在"的时间点，调用时求值。

    模块级算一次 now 会让这些夹具随时间腐坏：路由内部用的是真实时钟，import 到用例
    执行之间只要超过 ONLINE_TTL_SECONDS（CI worker 卡一下就够），本该"在线"的夹具
    就会被判成离线，用例随机挂。"""
    return _now() - timedelta(**delta)


def _reset_db_cache() -> None:
    from blade_agent.server import db as db_module

    db_module.dispose_all()


@dataclass
class FakeSession:
    id: str
    user_id: str
    shared: bool = False


class FakeEngine:
    def __init__(self, sessions: dict[str, FakeSession]) -> None:
        self._sessions = sessions

    def get_session(self, session_id: str):  # noqa: ANN201
        return self._sessions.get(session_id)


class FakeDaemonStore:
    def __init__(self, instances: list[DaemonInstance]) -> None:
        self._instances = instances

    def list_instances(self, user_id: str) -> list[DaemonInstance]:
        return [i for i in self._instances if i.user_id == user_id]


class FakeRuntimeIndex:
    def __init__(self, runtimes: dict[str, SessionRuntime]) -> None:
        self._runtimes = runtimes

    def get(self, session_id: str) -> SessionRuntime | None:
        return self._runtimes.get(session_id)


def _instance(
    instance_id: str,
    label: str,
    *,
    user_id: str = "u1",
    last_seen: datetime | None = None,
) -> DaemonInstance:
    seen = _now() if last_seen is None else last_seen
    return DaemonInstance(
        id=instance_id,
        user_id=user_id,
        machine_id=f"machine-{instance_id}",
        label=label,
        hostname=label,
        os="darwin",
        arch="arm64",
        blade_home="/Users/kim/.blade",
        workspace="/Users/kim/work",
        allowed_paths=["~/"],
        agent_runtimes=[],
        daemon_version="1.2.3",
        created_at=_now().isoformat(),
        last_seen_at=seen.isoformat(),
    )


@dataclass
class Harness:
    client: TestClient
    store: SessionComputerStore


def _harness(
    tmp_path: Path,
    *,
    instances: list[DaemonInstance] | None = None,
    sessions: dict[str, FakeSession] | None = None,
    runtimes: dict[str, SessionRuntime] | None = None,
) -> Harness:
    _reset_db_cache()
    store = SessionComputerStore(tmp_path / "sessions.db")
    app = FastAPI()
    app.include_router(remote_computers.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "u1"
    app.dependency_overrides[deps.get_engine] = lambda: FakeEngine(
        sessions if sessions is not None else {"s1": FakeSession("s1", "u1")}
    )
    app.dependency_overrides[deps.get_daemon_store] = lambda: FakeDaemonStore(
        instances if instances is not None else []
    )
    app.dependency_overrides[deps.get_session_computer_store] = lambda: store
    app.dependency_overrides[deps.get_session_runtime_index] = lambda: FakeRuntimeIndex(
        runtimes or {}
    )
    return Harness(TestClient(app), store)


def _daemon_runtime(session_id: str, daemon_id: str) -> SessionRuntime:
    return SessionRuntime(
        session_id=session_id,
        runtime_type="daemon",
        daemon_id=daemon_id,
        agent_runtime_id=None,
        provider_thread_id=None,
        blade_home=None,
        bound_at=_now().isoformat(),
    )


# ---- 列表 ----


def test_list_returns_every_computer_with_two_independent_columns(tmp_path: Path) -> None:
    harness = _harness(
        tmp_path,
        instances=[
            _instance("dmi_1", "mac-studio"),
            _instance("dmi_2", "win-lab", last_seen=_ago(hours=3)),
        ],
    )
    harness.store.set_enabled("s1", "dmi_2", "u1", True)

    body = harness.client.get("/api/sessions/s1/computers").json()
    by_id = {c["id"]: c for c in body["computers"]}

    assert len(by_id) == 2
    # 在线但未启动
    assert (by_id["dmi_1"]["online"], by_id["dmi_1"]["enabled"]) == (True, False)
    # 离线但本会话可用——两列互不影响
    assert (by_id["dmi_2"]["online"], by_id["dmi_2"]["enabled"]) == (False, True)


def test_list_is_empty_without_computers(tmp_path: Path) -> None:
    response = _harness(tmp_path).client.get("/api/sessions/s1/computers")
    assert response.status_code == 200
    assert response.json() == {"computers": []}


def test_list_hides_other_users_computers(tmp_path: Path) -> None:
    harness = _harness(
        tmp_path,
        instances=[_instance("dmi_1", "mine"), _instance("dmi_2", "theirs", user_id="u2")],
    )
    body = harness.client.get("/api/sessions/s1/computers").json()
    assert [c["id"] for c in body["computers"]] == ["dmi_1"]


def test_list_marks_primary_runtime(tmp_path: Path) -> None:
    harness = _harness(
        tmp_path,
        instances=[_instance("dmi_1", "mac-studio")],
        runtimes={"s1": _daemon_runtime("s1", "dmi_1")},
    )
    computer = harness.client.get("/api/sessions/s1/computers").json()["computers"][0]
    assert computer["is_primary"] is True
    assert computer["enabled"] is True


def test_list_rejects_other_users_session(tmp_path: Path) -> None:
    harness = _harness(tmp_path, sessions={"s1": FakeSession("s1", "someone-else")})
    assert harness.client.get("/api/sessions/s1/computers").status_code == 403


def test_list_rejects_unknown_session(tmp_path: Path) -> None:
    harness = _harness(tmp_path, sessions={})
    assert harness.client.get("/api/sessions/s1/computers").status_code == 404


# ---- 详情 ----


def test_info_exposes_the_anchors_the_agent_needs(tmp_path: Path) -> None:
    harness = _harness(tmp_path, instances=[_instance("dmi_1", "mac-studio")])
    body = harness.client.get("/api/sessions/s1/computers/mac-studio").json()

    assert body["id"] == "dmi_1"
    assert body["home"] == "/Users/kim"  # 从 blade_home 反推
    assert body["workspace"] == "/Users/kim/work"
    assert body["allowed_paths"] == ["~/"]
    assert body["os"] == "darwin"


def test_info_works_for_offline_computers(tmp_path: Path) -> None:
    harness = _harness(
        tmp_path,
        instances=[_instance("dmi_1", "mac-studio", last_seen=_ago(days=3))],
    )
    body = harness.client.get("/api/sessions/s1/computers/dmi_1").json()
    assert body["online"] is False
    assert body["label"] == "mac-studio"


def test_info_by_id_and_by_label_agree(tmp_path: Path) -> None:
    harness = _harness(tmp_path, instances=[_instance("dmi_1", "Mac-Studio")])
    by_label = harness.client.get("/api/sessions/s1/computers/mac-studio").json()
    by_id = harness.client.get("/api/sessions/s1/computers/dmi_1").json()
    assert by_label == by_id


def test_unknown_computer_is_404(tmp_path: Path) -> None:
    harness = _harness(tmp_path, instances=[_instance("dmi_1", "mac")])
    response = harness.client.get("/api/sessions/s1/computers/nope")
    assert response.status_code == 404
    assert "list" in response.json()["detail"]


def test_other_users_computer_is_404(tmp_path: Path) -> None:
    harness = _harness(tmp_path, instances=[_instance("dmi_9", "theirs", user_id="u2")])
    assert harness.client.get("/api/sessions/s1/computers/dmi_9").status_code == 404


def test_duplicate_labels_ask_for_an_id(tmp_path: Path) -> None:
    harness = _harness(
        tmp_path, instances=[_instance("dmi_1", "mac"), _instance("dmi_2", "mac")]
    )
    response = harness.client.get("/api/sessions/s1/computers/mac")
    assert response.status_code == 409
    detail = response.json()["detail"]
    assert "dmi_1" in detail and "dmi_2" in detail


# ---- 启动 / 停止 ----


def test_start_then_stop(tmp_path: Path) -> None:
    harness = _harness(tmp_path, instances=[_instance("dmi_1", "mac")])

    started = harness.client.put(
        "/api/sessions/s1/computers/mac/enabled", json={"enabled": True}
    )
    assert started.status_code == 200
    assert started.json()["enabled"] is True

    stopped = harness.client.put(
        "/api/sessions/s1/computers/mac/enabled", json={"enabled": False}
    )
    assert stopped.json()["enabled"] is False


def test_start_works_while_the_computer_is_offline(tmp_path: Path) -> None:
    """离线也能登记：等它上线就直接可用，不必回头再点一次。"""
    harness = _harness(
        tmp_path,
        instances=[_instance("dmi_1", "mac", last_seen=_ago(days=1))],
    )
    body = harness.client.put(
        "/api/sessions/s1/computers/mac/enabled", json={"enabled": True}
    ).json()
    assert (body["enabled"], body["online"]) == (True, False)


@pytest.mark.parametrize("enabled", [True, False], ids=["start", "stop"])
def test_repeating_the_same_call_is_idempotent(tmp_path: Path, enabled: bool) -> None:
    harness = _harness(tmp_path, instances=[_instance("dmi_1", "mac")])
    url = "/api/sessions/s1/computers/mac/enabled"
    first = harness.client.put(url, json={"enabled": enabled})
    second = harness.client.put(url, json={"enabled": enabled})
    assert first.status_code == second.status_code == 200
    assert first.json() == second.json()


def test_cannot_stop_the_session_own_computer(tmp_path: Path) -> None:
    harness = _harness(
        tmp_path,
        instances=[_instance("dmi_1", "mac-studio")],
        runtimes={"s1": _daemon_runtime("s1", "dmi_1")},
    )
    response = harness.client.put(
        "/api/sessions/s1/computers/mac-studio/enabled", json={"enabled": False}
    )
    assert response.status_code == 409
    assert "会话" in response.json()["detail"]


def test_enabled_is_scoped_to_one_session(tmp_path: Path) -> None:
    harness = _harness(
        tmp_path,
        instances=[_instance("dmi_1", "mac")],
        sessions={"s1": FakeSession("s1", "u1"), "s2": FakeSession("s2", "u1")},
    )
    harness.client.put("/api/sessions/s1/computers/mac/enabled", json={"enabled": True})

    other = harness.client.get("/api/sessions/s2/computers").json()["computers"][0]
    assert other["enabled"] is False


def test_cannot_enable_a_computer_on_someone_elses_session(tmp_path: Path) -> None:
    harness = _harness(
        tmp_path,
        instances=[_instance("dmi_1", "mac")],
        sessions={"s1": FakeSession("s1", "someone-else")},
    )
    response = harness.client.put(
        "/api/sessions/s1/computers/mac/enabled", json={"enabled": True}
    )
    assert response.status_code == 403
    assert harness.store.links("s1") == {}


def test_error_messages_strip_control_characters(tmp_path: Path) -> None:
    """CLI 原样打印服务端 detail，不会再过一遍它自己的渲染清洗。

    label 来自远程机器的 hostname，是用户可控输入；ESC 从这里能注入 ANSI 序列。
    """
    harness = _harness(
        tmp_path,
        instances=[_instance("dmi_1", "mac\x1b[31m-studio")],
        runtimes={"s1": _daemon_runtime("s1", "dmi_1")},
    )
    detail = harness.client.put(
        "/api/sessions/s1/computers/dmi_1/enabled", json={"enabled": False}
    ).json()["detail"]
    assert "\x1b" not in detail
    assert "mac[31m-studio" in detail


def test_not_found_message_strips_control_characters(tmp_path: Path) -> None:
    """控制字符只能以百分号编码进 URL（httpx 自己就拦原始 ESC），ASGI 会解回来。"""
    harness = _harness(tmp_path, instances=[_instance("dmi_1", "mac")])
    response = harness.client.get("/api/sessions/s1/computers/no%1B%5B31mpe")
    assert response.status_code == 404
    assert "\x1b" not in response.json()["detail"]


def test_response_label_keeps_the_stored_value(tmp_path: Path) -> None:
    """只清洗文案不清洗数据：列表里看到的名字必须就是能匹配上的名字。"""
    harness = _harness(tmp_path, instances=[_instance("dmi_1", "mac\x1b[31m-studio")])
    label = harness.client.get("/api/sessions/s1/computers").json()["computers"][0]["label"]
    assert label == "mac\x1b[31m-studio"


# ---- 执行与文件操作 ----


class FakeRegistry:
    """记录下发给 daemon 的 RPC，并按 method 回放预设结果。"""

    def __init__(self, results: dict[str, dict] | None = None) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.results = results or {}

    async def send_request(self, daemon_id, method, params=None, timeout=120):  # noqa: ANN001
        self.calls.append((method, params or {}))
        return {"ok": True, "result": self.results.get(method, {})}

    def methods(self) -> list[str]:
        return [method for method, _ in self.calls]

    def params_for(self, method: str) -> dict:
        return next(params for name, params in self.calls if name == method)


def _ops_harness(
    tmp_path: Path,
    *,
    registry: FakeRegistry,
    enabled: bool = True,
    online: bool = True,
    label: str = "mac-studio",
) -> Harness:
    instance = _instance(
        "dmi_1", label, last_seen=None if online else _ago(days=2)
    )
    harness = _harness(tmp_path, instances=[instance])
    harness.client.app.dependency_overrides[deps.get_daemon_registry] = lambda: registry
    if enabled:
        harness.store.set_enabled("s1", "dmi_1", "u1", True)
    return harness


def test_exec_anchors_at_home_and_uses_agent_access(tmp_path: Path) -> None:
    registry = FakeRegistry({"execute_command": {"output": "hi", "exit_code": 0}})
    harness = _ops_harness(tmp_path, registry=registry)

    body = harness.client.post(
        "/api/sessions/s1/computers/mac-studio/exec", json={"command": "echo hi"}
    ).json()

    assert body["output"] == "hi"
    assert body["cwd"] == "/Users/kim"  # 不传 cwd 落在主目录
    # prepare 先于 execute：取消请求赶在执行开始前到达也要能生效
    assert registry.methods() == ["prepare_execution", "execute_command"]
    params = registry.params_for("execute_command")
    assert params["agent_access"] is True
    assert params["timeout_sec"] == 120


def test_exec_resolves_relative_cwd_against_home(tmp_path: Path) -> None:
    registry = FakeRegistry({"execute_command": {"output": "", "exit_code": 0}})
    harness = _ops_harness(tmp_path, registry=registry)
    harness.client.post(
        "/api/sessions/s1/computers/dmi_1/exec",
        json={"command": "pwd", "cwd": "proj/api"},
    )
    assert registry.params_for("execute_command")["cwd"] == "/Users/kim/proj/api"


def test_exec_keeps_absolute_cwd(tmp_path: Path) -> None:
    registry = FakeRegistry({"execute_command": {"output": "", "exit_code": 0}})
    harness = _ops_harness(tmp_path, registry=registry)
    harness.client.post(
        "/api/sessions/s1/computers/dmi_1/exec",
        json={"command": "pwd", "cwd": "/opt/data"},
    )
    assert registry.params_for("execute_command")["cwd"] == "/opt/data"


@pytest.mark.parametrize(
    ("path", "expected"),
    [("~", "/Users/kim"), ("~/proj", "/Users/kim/proj"), ("", "/Users/kim")],
    ids=["tilde", "tilde-path", "empty"],
)
def test_paths_understand_home_shorthands(tmp_path: Path, path: str, expected: str) -> None:
    registry = FakeRegistry({"path_info": {"exists": True, "is_dir": True}})
    harness = _ops_harness(tmp_path, registry=registry)
    body = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/fs/stat", json={"path": path}
    ).json()
    assert body["path"] == expected


def test_exec_rejects_an_unstarted_computer(tmp_path: Path) -> None:
    """没 start 就能操作的话，用户在界面上取消勾选等于没收回任何权限。"""
    registry = FakeRegistry()
    harness = _ops_harness(tmp_path, registry=registry, enabled=False)
    response = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/exec", json={"command": "echo hi"}
    )
    assert response.status_code == 403
    assert "start" in response.json()["detail"]
    assert registry.calls == []


def test_exec_rejects_an_offline_computer(tmp_path: Path) -> None:
    registry = FakeRegistry()
    harness = _ops_harness(tmp_path, registry=registry, online=False)
    response = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/exec", json={"command": "echo hi"}
    )
    assert response.status_code == 409
    assert "离线" in response.json()["detail"]
    assert registry.calls == []


def test_exec_rejects_an_empty_command(tmp_path: Path) -> None:
    harness = _ops_harness(tmp_path, registry=FakeRegistry())
    assert (
        harness.client.post(
            "/api/sessions/s1/computers/dmi_1/exec", json={"command": "   "}
        ).status_code
        == 400
    )


@pytest.mark.parametrize("timeout", [-1, 100000], ids=["negative", "too-large"])
def test_exec_rejects_bad_timeouts(tmp_path: Path, timeout: int) -> None:
    harness = _ops_harness(tmp_path, registry=FakeRegistry())
    response = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/exec",
        json={"command": "sleep 1", "timeout_sec": timeout},
    )
    assert response.status_code == 400


def test_exec_treats_zero_timeout_as_unset(tmp_path: Path) -> None:
    """0 当作"没传"落回默认值，而不是报错——调用方省略和填 0 是同一个意思。"""
    registry = FakeRegistry({"execute_command": {"output": "", "exit_code": 0}})
    harness = _ops_harness(tmp_path, registry=registry)
    harness.client.post(
        "/api/sessions/s1/computers/dmi_1/exec",
        json={"command": "sleep 1", "timeout_sec": 0},
    )
    assert registry.params_for("execute_command")["timeout_sec"] == 120


def test_read_checks_size_before_fetching_content(tmp_path: Path) -> None:
    """超限的文件一旦真读回来，撑爆的是整条 daemon 连接，不是这一个请求。"""
    registry = FakeRegistry(
        {"path_info": {"exists": True, "is_dir": False, "size": 40 * 1024 * 1024}}
    )
    harness = _ops_harness(tmp_path, registry=registry)
    response = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/fs/read", json={"path": "big.bin"}
    )
    assert response.status_code == 413
    assert "read_file" not in registry.methods()


def test_read_returns_content_within_the_limit(tmp_path: Path) -> None:
    encoded = base64.b64encode(b"hello").decode()
    registry = FakeRegistry({
        "path_info": {"exists": True, "is_dir": False, "size": 5},
        "read_file": {"content_base64": encoded},
    })
    harness = _ops_harness(tmp_path, registry=registry)
    body = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/fs/read", json={"path": "a.txt"}
    ).json()
    assert base64.b64decode(body["content_base64"]) == b"hello"
    assert registry.params_for("read_file")["agent_access"] is True


def test_read_rejects_a_directory(tmp_path: Path) -> None:
    registry = FakeRegistry({"path_info": {"exists": True, "is_dir": True}})
    harness = _ops_harness(tmp_path, registry=registry)
    assert (
        harness.client.post(
            "/api/sessions/s1/computers/dmi_1/fs/read", json={"path": "proj"}
        ).status_code
        == 400
    )


def test_write_rejects_content_over_the_limit(tmp_path: Path) -> None:
    registry = FakeRegistry()
    harness = _ops_harness(tmp_path, registry=registry)
    payload = base64.b64encode(b"x" * (33 * 1024 * 1024)).decode()
    response = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/fs/write",
        json={"path": "big.bin", "content_base64": payload},
    )
    assert response.status_code == 413
    assert registry.calls == []


def test_write_rejects_invalid_base64(tmp_path: Path) -> None:
    harness = _ops_harness(tmp_path, registry=FakeRegistry())
    response = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/fs/write",
        json={"path": "a.txt", "content_base64": "not base64!!"},
    )
    assert response.status_code == 400


def test_remove_requires_recursive_for_a_directory(tmp_path: Path) -> None:
    registry = FakeRegistry({"path_info": {"exists": True, "is_dir": True}})
    harness = _ops_harness(tmp_path, registry=registry)
    response = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/fs/remove", json={"path": "proj"}
    )
    assert response.status_code == 400
    assert "recursive" in response.json()["detail"]
    assert "remove_directory" not in registry.methods()


def test_remove_picks_the_rpc_by_path_kind(tmp_path: Path) -> None:
    registry = FakeRegistry({"path_info": {"exists": True, "is_dir": True}})
    harness = _ops_harness(tmp_path, registry=registry)
    harness.client.post(
        "/api/sessions/s1/computers/dmi_1/fs/remove",
        json={"path": "proj", "recursive": True},
    )
    assert "remove_directory" in registry.methods()

    file_registry = FakeRegistry({"path_info": {"exists": True, "is_dir": False}})
    file_harness = _ops_harness(tmp_path, registry=file_registry)
    file_harness.client.post(
        "/api/sessions/s1/computers/dmi_1/fs/remove", json={"path": "a.txt"}
    )
    assert "remove_path" in file_registry.methods()


def test_remove_reports_a_missing_path(tmp_path: Path) -> None:
    registry = FakeRegistry({"path_info": {"exists": False}})
    harness = _ops_harness(tmp_path, registry=registry)
    assert (
        harness.client.post(
            "/api/sessions/s1/computers/dmi_1/fs/remove", json={"path": "gone"}
        ).status_code
        == 404
    )


def test_copy_picks_the_rpc_by_recursive_flag(tmp_path: Path) -> None:
    registry = FakeRegistry()
    harness = _ops_harness(tmp_path, registry=registry)
    harness.client.post(
        "/api/sessions/s1/computers/dmi_1/fs/copy",
        json={"source": "a", "target": "b", "recursive": True},
    )
    assert registry.methods() == ["copy_directory"]
    assert registry.params_for("copy_directory")["source"] == "/Users/kim/a"


def test_daemon_disconnect_becomes_a_readable_409(tmp_path: Path) -> None:
    class DisconnectingRegistry(FakeRegistry):
        async def send_request(self, daemon_id, method, params=None, timeout=120):  # noqa: ANN001
            from blade_agent.server.daemon_registry import DaemonDisconnected

            raise DaemonDisconnected("daemon dmi_1 not connected")

    harness = _ops_harness(tmp_path, registry=DisconnectingRegistry())
    response = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/exec", json={"command": "echo hi"}
    )
    assert response.status_code == 409
    assert "已断开" in response.json()["detail"]


def test_error_detail_strips_control_characters_from_labels(tmp_path: Path) -> None:
    registry = FakeRegistry()
    harness = _ops_harness(
        tmp_path, registry=registry, enabled=False, label="mac\x1b[31m-studio"
    )
    detail = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/exec", json={"command": "echo hi"}
    ).json()["detail"]
    assert "\x1b" not in detail
