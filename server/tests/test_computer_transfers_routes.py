"""大文件搬运的 REST：两条独立通道、票据鉴权、续传点。"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from fastapi import FastAPI

from blade_agent.server import deps
from blade_agent.server.computer_transfer_store import ComputerTransferStore
from blade_agent.server.routes import computer_transfers

# 复用隔壁的夹具：server/tests 不是包，用绝对导入（pytest 会把测试目录放进 sys.path）
from test_remote_computers_routes import FakeRegistry, _harness, _instance


@pytest.fixture()
def env(tmp_path: Path):  # noqa: ANN201
    from blade_agent.server import db as db_module

    db_module.dispose_all()
    registry = FakeRegistry()
    transfers = ComputerTransferStore(tmp_path / "transfers")
    harness = _harness(tmp_path, instances=[_instance("dmi_1", "mac-studio")])
    harness.store.set_enabled("s1", "dmi_1", "u1", True)

    app: FastAPI = harness.client.app
    app.include_router(computer_transfers.session_router)
    app.include_router(computer_transfers.daemon_router)
    app.dependency_overrides[deps.get_daemon_registry] = lambda: registry
    app.dependency_overrides[deps.get_computer_transfer_store] = lambda: transfers
    return harness.client, registry, transfers


def _start_push(client, size: int, digest: str | None = None):  # noqa: ANN202
    body = {"direction": "push", "remote_path": "a.bin", "size": size}
    if digest:
        body["sha256"] = digest
    return client.post(
        "/api/sessions/s1/computers/dmi_1/transfers", json=body
    )


# ---- push：CLI 上传，电脑来取 ----


def test_push_uploads_in_chunks_and_reports_the_resume_point(env) -> None:
    client, _, _ = env
    transfer = _start_push(client, 6).json()
    assert transfer["received"] == 0

    base = f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}"
    first = client.put(f"{base}/chunk?offset=0", content=b"abc").json()
    assert first["received"] == 3
    second = client.put(f"{base}/chunk?offset=3", content=b"def").json()
    assert second["received"] == 6


def test_push_resume_reads_the_committed_offset(env) -> None:
    """断线重来：先查 received，从那里接着传。"""
    client, _, _ = env
    transfer = _start_push(client, 9).json()
    base = f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}"
    client.put(f"{base}/chunk?offset=0", content=b"abc")

    resumed_from = client.get(base).json()["received"]
    assert resumed_from == 3
    client.put(f"{base}/chunk?offset={resumed_from}", content=b"defghi")
    assert client.get(base).json()["received"] == 9


def test_push_rejects_an_out_of_order_chunk(env) -> None:
    client, _, _ = env
    transfer = _start_push(client, 6).json()
    base = f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}"
    response = client.put(f"{base}/chunk?offset=4", content=b"x")
    assert response.status_code == 409


def test_commit_hands_the_file_to_the_computer(env) -> None:
    client, registry, transfers = env
    payload = b"hello world"
    transfer = _start_push(
        client, len(payload), hashlib.sha256(payload).hexdigest()
    ).json()
    base = f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}"
    client.put(f"{base}/chunk?offset=0", content=payload)

    delivering = client.post(f"{base}/commit").json()
    # 只等一个应答；真正落盘在那台电脑上后台跑，完成由它回报
    assert delivering["state"] == "delivering"
    assert "transfer_pull" in registry.methods()
    params = registry.params_for("transfer_pull")
    assert params["path"] == "/Users/kim/a.bin"  # 相对路径钉在主目录上
    assert params["token"]

    token = transfers.get(transfer["id"]).token
    finished = client.post(
        f"/api/daemon/transfers/{transfer['id']}/complete?token={token}"
    ).json()
    assert finished["state"] == "done"


def test_commit_refuses_incomplete_content(env) -> None:
    client, registry, _ = env
    transfer = _start_push(client, 10).json()
    base = f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}"
    client.put(f"{base}/chunk?offset=0", content=b"abc")
    response = client.post(f"{base}/commit")
    assert response.status_code == 409
    assert "不完整" in response.json()["detail"]
    assert "transfer_pull" not in registry.methods()


def test_commit_catches_corruption_before_delivering(env) -> None:
    """校验和不对就别把坏内容再送到用户机器上。"""
    client, registry, _ = env
    transfer = _start_push(
        client, 5, hashlib.sha256(b"hello").hexdigest()
    ).json()
    base = f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}"
    client.put(f"{base}/chunk?offset=0", content=b"world")
    response = client.post(f"{base}/commit")
    assert response.status_code == 409
    assert "校验和" in response.json()["detail"]
    assert "transfer_pull" not in registry.methods()


# ---- pull：电脑上传，CLI 来取 ----


def test_pull_asks_the_computer_to_push_and_serves_the_result(env) -> None:
    client, registry, transfers = env
    registry.results["path_info"] = {"exists": True, "is_dir": False, "size": 5}

    transfer = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "a.bin"},
    ).json()
    assert transfer["size"] == 5
    assert "transfer_push" in registry.methods()

    token = transfers.get(transfer["id"]).token
    daemon_base = f"/api/daemon/transfers/{transfer['id']}"
    uploaded = client.put(
        f"{daemon_base}/chunk?token={token}&offset=0", content=b"hello"
    ).json()
    assert uploaded["state"] == "ready"

    content = client.get(
        f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}/content"
    )
    assert content.content == b"hello"


def test_pull_content_is_not_served_before_it_is_ready(env) -> None:
    client, registry, _ = env
    registry.results["path_info"] = {"exists": True, "is_dir": False, "size": 5}
    transfer = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "a.bin"},
    ).json()
    response = client.get(
        f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}/content"
    )
    assert response.status_code == 409


def test_pull_rejects_a_directory(env) -> None:
    client, registry, _ = env
    registry.results["path_info"] = {"exists": True, "is_dir": True}
    response = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "proj"},
    )
    assert response.status_code == 400
    assert "打包" in response.json()["detail"]


# ---- 票据 ----


def test_daemon_endpoints_reject_a_wrong_token(env) -> None:
    """票据是这条通道的全部凭据——它没有用户的 API key。"""
    client, registry, transfers = env
    registry.results["path_info"] = {"exists": True, "is_dir": False, "size": 5}
    transfer = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "a.bin"},
    ).json()

    response = client.put(
        f"/api/daemon/transfers/{transfer['id']}/chunk?token=guessed&offset=0",
        content=b"x",
    )
    assert response.status_code == 404


def test_a_token_cannot_be_used_on_another_transfer(env) -> None:
    client, registry, transfers = env
    registry.results["path_info"] = {"exists": True, "is_dir": False, "size": 5}
    first = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "a.bin"},
    ).json()
    second = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "b.bin"},
    ).json()

    stolen = transfers.get(second["id"]).token
    response = client.put(
        f"/api/daemon/transfers/{first['id']}/chunk?token={stolen}&offset=0",
        content=b"x",
    )
    assert response.status_code == 404


def test_daemon_can_fetch_a_push_in_ranges(env) -> None:
    client, _, transfers = env
    payload = b"0123456789"
    transfer = _start_push(client, len(payload)).json()
    base = f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}"
    client.put(f"{base}/chunk?offset=0", content=payload)

    token = transfers.get(transfer["id"]).token
    chunk = client.get(
        f"/api/daemon/transfers/{transfer['id']}/content?token={token}&offset=4&length=3"
    )
    assert chunk.content == b"456"


def test_daemon_can_report_failure_instead_of_leaving_the_cli_polling(env) -> None:
    client, registry, transfers = env
    registry.results["path_info"] = {"exists": True, "is_dir": False, "size": 5}
    transfer = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "a.bin"},
    ).json()
    token = transfers.get(transfer["id"]).token

    client.post(
        f"/api/daemon/transfers/{transfer['id']}/failed?token={token}&reason=磁盘满了"
    )
    state = client.get(
        f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}"
    ).json()
    assert state["state"] == "failed"
    assert "磁盘满了" in state["error"]


# ---- 归属隔离 ----


def test_another_session_cannot_touch_the_transfer(env) -> None:
    client, _, _ = env
    transfer = _start_push(client, 3).json()
    response = client.get(f"/api/sessions/s2/computers/dmi_1/transfers/{transfer['id']}")
    assert response.status_code in (403, 404)


def test_delete_cleans_up_the_temp_file(env) -> None:
    client, _, transfers = env
    transfer = _start_push(client, 3).json()
    path = transfers.get(transfer["id"]).temp_path
    assert path.exists()
    client.delete(f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}")
    assert not path.exists()


# ---- review 修复的回归钉子 ----


def test_transfer_is_bound_to_its_computer(tmp_path: Path) -> None:
    """拿 A 的传输走 B 的地址，会把文件按 A 的路径写到 B 上去。"""
    from blade_agent.server import db as db_module

    db_module.dispose_all()
    registry = FakeRegistry()
    transfers = ComputerTransferStore(tmp_path / "transfers")
    harness = _harness(
        tmp_path,
        instances=[_instance("dmi_1", "mac"), _instance("dmi_2", "win")],
    )
    harness.store.set_enabled("s1", "dmi_1", "u1", True)
    harness.store.set_enabled("s1", "dmi_2", "u1", True)
    app = harness.client.app
    app.include_router(computer_transfers.session_router)
    app.dependency_overrides[deps.get_daemon_registry] = lambda: registry
    app.dependency_overrides[deps.get_computer_transfer_store] = lambda: transfers

    created = harness.client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "push", "remote_path": "a.bin", "size": 3},
    ).json()

    # 同一个会话，换一台电脑的地址
    wrong = harness.client.get(
        f"/api/sessions/s1/computers/dmi_2/transfers/{created['id']}"
    )
    assert wrong.status_code == 404
    right = harness.client.get(
        f"/api/sessions/s1/computers/dmi_1/transfers/{created['id']}"
    )
    assert right.status_code == 200


def test_oversized_chunk_is_rejected_before_buffering(env) -> None:
    """畸形请求不该在校验之前就把内存吃满。"""
    client, _, _ = env
    transfer = _start_push(client, 4).json()
    base = f"/api/sessions/s1/computers/dmi_1/transfers/{transfer['id']}"
    response = client.put(f"{base}/chunk?offset=0", content=b"x" * 64)
    assert response.status_code == 413


def test_pull_of_an_empty_file_can_reach_ready(env) -> None:
    """零字节文件一个块都不会发，服务端会永远停在 uploading。"""
    client, registry, transfers = env
    registry.results["path_info"] = {"exists": True, "is_dir": False, "size": 0}
    created = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "empty.bin"},
    ).json()
    token = transfers.get(created["id"]).token
    state = client.put(
        f"/api/daemon/transfers/{created['id']}/chunk?token={token}&offset=0",
        content=b"",
    ).json()
    assert state["state"] == "ready"


def test_rpc_carries_a_path_not_an_absolute_url(env) -> None:
    """反向代理后面 request.base_url 是内网地址，下发它 daemon 连不上。"""
    client, registry, _ = env
    registry.results["path_info"] = {"exists": True, "is_dir": False, "size": 5}
    client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "a.bin"},
    )
    params = registry.params_for("transfer_push")
    assert params["endpoint"].startswith("/api/daemon/transfers/")
    assert "url" not in params


def test_reads_keep_a_transfer_out_of_the_idle_sweep(env) -> None:
    """读不刷新活动时间的话，下了半小时还没下完的大文件会被清扫删掉。"""
    from datetime import timedelta

    from blade_agent.server.computer_transfer_store import TRANSFER_IDLE_TIMEOUT, _now

    client, registry, transfers = env
    registry.results["path_info"] = {"exists": True, "is_dir": False, "size": 5}
    created = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "a.bin"},
    ).json()
    token = transfers.get(created["id"]).token
    client.put(
        f"/api/daemon/transfers/{created['id']}/chunk?token={token}&offset=0",
        content=b"hello",
    )

    # 假装它已经闲置很久了
    transfer = transfers.get(created["id"])
    transfer.updated_at = _now() - TRANSFER_IDLE_TIMEOUT - timedelta(minutes=1)

    # 一次读应该把它拉回"活动"
    client.get(
        f"/api/sessions/s1/computers/dmi_1/transfers/{created['id']}/content?offset=0&length=5"
    )
    assert transfers.sweep() == 0
    assert transfers.get(created["id"]) is not None


def test_pull_content_can_be_fetched_in_slices(env) -> None:
    """整文件一把给出去的话，连接一断客户端只能从头再来。"""
    client, registry, transfers = env
    registry.results["path_info"] = {"exists": True, "is_dir": False, "size": 10}
    created = client.post(
        "/api/sessions/s1/computers/dmi_1/transfers",
        json={"direction": "pull", "remote_path": "a.bin"},
    ).json()
    token = transfers.get(created["id"]).token
    client.put(
        f"/api/daemon/transfers/{created['id']}/chunk?token={token}&offset=0",
        content=b"0123456789",
    )

    base = f"/api/sessions/s1/computers/dmi_1/transfers/{created['id']}/content"
    assert client.get(f"{base}?offset=0&length=4").content == b"0123"
    assert client.get(f"{base}?offset=4&length=4").content == b"4567"
    assert client.get(f"{base}?offset=8&length=4").content == b"89"


def test_polling_state_also_counts_as_activity(env) -> None:
    from datetime import timedelta

    from blade_agent.server.computer_transfer_store import TRANSFER_IDLE_TIMEOUT, _now

    client, _, transfers = env
    created = _start_push(client, 3).json()
    transfers.get(created["id"]).updated_at = (
        _now() - TRANSFER_IDLE_TIMEOUT - timedelta(minutes=1)
    )
    client.get(f"/api/sessions/s1/computers/dmi_1/transfers/{created['id']}")
    assert transfers.sweep() == 0
