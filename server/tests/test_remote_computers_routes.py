"""远程电脑的 REST：列表、详情、启动/停止，以及隔离守卫。"""

from __future__ import annotations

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
