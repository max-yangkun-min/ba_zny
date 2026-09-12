"""单容器多 uvicorn 的配额、标识与 daemon 转发行为。"""

from __future__ import annotations

import json

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import daemon_forward
from blade_agent.server.backend_marker import BackendMarker, backend_name, worker_id
from blade_agent.server.daemon_registry import DaemonDisconnected, DaemonRegistry, DaemonVersionError
from blade_agent.server.http_admission import HTTPBudgets, Limits, scaled_limits, worker_count


def _client() -> TestClient:
    app = FastAPI()

    @app.get("/api/ok")
    def ok() -> dict[str, bool]:
        return {"ok": True}

    return TestClient(BackendMarker(app))


# --------------------------------------------------------------------------
# 配额：多 worker 必须均分，否则部署级容量静默放大 N 倍
# --------------------------------------------------------------------------


def test_limits_are_unchanged_for_a_single_worker(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)
    assert worker_count() == 1
    assert scaled_limits() == {
        "ordinary": Limits(64, 20),
        "control": Limits(8, 2),
        "auth": Limits(20, None),
        "transport": Limits(64, None),
    }
    assert HTTPBudgets().limits["ordinary"] == Limits(64, 20)


def test_limits_are_divided_across_workers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "4")
    assert worker_count() == 4
    limits = scaled_limits()
    # 全局与每用户容量都按 worker 数均分，总和回到部署级默认值。
    assert limits["ordinary"] == Limits(16, 5)
    assert limits["control"] == Limits(2, 1)
    assert limits["auth"] == Limits(5, None)
    assert limits["transport"] == Limits(16, None)


def test_limits_never_scale_to_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    # worker 数超过 control 池的容量时，整除会得到 0，那样所有请求都会被拒，
    # 而不是被均分。每个池至少留 1。
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "32")
    limits = scaled_limits()
    assert limits["control"].total == 1
    assert limits["control"].per_user == 1
    assert all(limit.total >= 1 for limit in limits.values())


@pytest.mark.parametrize("raw", ["", "  ", "abc", "0", "-2"])
def test_invalid_worker_count_falls_back_to_single(monkeypatch: pytest.MonkeyPatch, raw: str) -> None:
    # 非法值不能把配额压成 0；退回单 worker 语义，并对非数字值给出日志。
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", raw)
    assert worker_count() == 1
    assert scaled_limits()["ordinary"] == Limits(64, 20)


# --------------------------------------------------------------------------
# X-Blade-Backend worker 标识
# --------------------------------------------------------------------------


def test_backend_name_is_unchanged_without_a_worker_id(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("BLADE_AGENT_WORKER_ID", raising=False)
    assert worker_id() == ""
    assert backend_name() == b"python"
    assert _client().get("/api/ok").headers["X-Blade-Backend"] == "python"


def test_backend_name_reports_the_worker_id(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_WORKER_ID", "2")
    assert backend_name() == b"python-2"
    assert _client().get("/api/ok").headers["X-Blade-Backend"] == "python-2"


def test_backend_name_does_not_overwrite_a_relayed_marker(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_WORKER_ID", "2")
    app = FastAPI()

    @app.get("/api/relayed")
    def relayed() -> object:
        from fastapi import Response

        return Response(status_code=200, headers={"X-Blade-Backend": "python-daemon"})

    response = TestClient(BackendMarker(app)).get("/api/relayed")
    assert response.headers["X-Blade-Backend"] == "python-daemon"


_ORIGINAL_ASYNC_CLIENT = httpx.AsyncClient


def patch_async_client(monkeypatch: pytest.MonkeyPatch, transport: httpx.MockTransport) -> None:
    """让被导入方用 mock transport 的 client。

    daemon_forward 直接 import httpx，所以不能替换 httpx.AsyncClient——
    那会连我们自己的构造也替换掉，形成递归。这里换成包一层原始实现。
    """

    def factory(**kwargs: object) -> httpx.AsyncClient:
        return _ORIGINAL_ASYNC_CLIENT(**{"transport": transport, **kwargs})  # type: ignore[arg-type]

    monkeypatch.setattr(daemon_forward.httpx, "AsyncClient", factory)


# --------------------------------------------------------------------------
# daemon 跨 worker 转发
# --------------------------------------------------------------------------


def test_forwarding_is_disabled_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    # 单实例部署不设这些变量，转发路径整个不启用。
    monkeypatch.delenv("BLADE_AGENT_DAEMON_WORKER_URL", raising=False)
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    assert daemon_forward.daemon_worker_url() == ""
    assert daemon_forward.is_forwarding_enabled() is False


def test_daemon_worker_does_not_forward(monkeypatch: pytest.MonkeyPatch) -> None:
    # daemon worker 自己持有连接，转发必须关闭，否则与 online 端点形成环路。
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18030")
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
    assert daemon_forward.is_forwarding_enabled() is False


def test_http_worker_forwards_when_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18030/")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    assert daemon_forward.daemon_worker_url() == "http://127.0.0.1:18030"
    assert daemon_forward.is_forwarding_enabled() is True


@pytest.mark.asyncio
async def test_send_request_forwards_to_the_daemon_worker(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon-worker")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"result": {"ok": True, "value": 7}})

    transport = httpx.MockTransport(handler)
    patch_async_client(monkeypatch, transport)

    result = await DaemonRegistry().send_request("d-1", "prepare_execution", {"a": 1}, timeout=30)
    assert result == {"ok": True, "value": 7}
    assert seen["url"] == "http://daemon-worker/internal/daemon/rpc"
    assert seen["body"] == {
        "daemon_id": "d-1",
        "method": "prepare_execution",
        "params": {"a": 1},
        "timeout": 30,
    }


@pytest.mark.asyncio
async def test_send_request_keeps_the_local_error_without_forwarding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 未启用转发时，异常类型与原来一致：调用方按类型决定提示文案。
    monkeypatch.delenv("BLADE_AGENT_DAEMON_WORKER_URL", raising=False)
    with pytest.raises(DaemonDisconnected):
        await DaemonRegistry().send_request("d-missing", "noop")


@pytest.mark.asyncio
async def test_forwarded_version_error_keeps_its_type(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon-worker")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    transport = httpx.MockTransport(
        lambda request: httpx.Response(410, json={"detail": "当前 daemon 版本过低，请升级 daemon 后再使用该功能"})
    )
    patch_async_client(monkeypatch, transport)
    with pytest.raises(DaemonVersionError):
        await DaemonRegistry().send_request("d-1", "native_chat")


@pytest.mark.asyncio
async def test_forwarded_timeout_becomes_a_timeout_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon-worker")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    transport = httpx.MockTransport(lambda request: httpx.Response(504, json={"detail": "timeout"}))
    patch_async_client(monkeypatch, transport)
    with pytest.raises(TimeoutError):
        await DaemonRegistry().send_request("d-1", "native_chat")


@pytest.mark.asyncio
async def test_unreachable_daemon_worker_is_reported_as_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 传输层失败必须是 DaemonForwardUnavailable，不能伪装成超时或未连接：
    # 那两类会被上层翻译成用户可见的功能性提示，而这里其实是基础设施故障。
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon-worker")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)

    def raise_connect(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    transport = httpx.MockTransport(raise_connect)
    patch_async_client(monkeypatch, transport)
    with pytest.raises(daemon_forward.DaemonForwardUnavailable):
        await DaemonRegistry().send_request("d-1", "noop")


@pytest.mark.asyncio
async def test_is_online_async_checks_local_first(monkeypatch: pytest.MonkeyPatch) -> None:
    # 本地命中就不该发起转发；否则每个在线判定都会多一次跨进程往返。
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon-worker")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json={"online": False})

    transport = httpx.MockTransport(handler)
    patch_async_client(monkeypatch, transport)

    registry = DaemonRegistry()
    registry._connections["local"] = object()  # 只验证短路，不构造完整连接
    assert await registry.is_online_async("local") is True
    assert called is False

    # 本地没有时才询问 daemon worker。
    assert await registry.is_online_async("remote") is False
    assert called is True


@pytest.mark.asyncio
async def test_online_probe_failure_reads_as_offline(monkeypatch: pytest.MonkeyPatch) -> None:
    # 探测失败按离线处理：调用方拿到的语义是“现在不能对它发请求”，
    # 而连接不可达确实满足这个语义。返回 True 会让后续 RPC 失败得更晚。
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon-worker")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)

    def raise_connect(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    transport = httpx.MockTransport(raise_connect)
    patch_async_client(monkeypatch, transport)
    registry = DaemonRegistry()
    assert await registry.is_online_async("d-1") is False
