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
from blade_agent.server.http_admission import (
    _DEFAULT_LIMITS,
    HTTPBudgets,
    Limits,
    scaled_limits,
    worker_count,
)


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
        "ordinary": Limits(512, 32),
        "control": Limits(8, 2),
        "auth": Limits(20, None),
        "transport": Limits(64, None),
    }
    assert HTTPBudgets().limits["ordinary"] == Limits(512, 32)


def test_pool_totals_are_divided_across_workers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "4")
    assert worker_count() == 4
    limits = scaled_limits()
    # 池总量是部署级容量，每个进程各持一份，必须均分才不会放大 N 倍。
    # ordinary 是部署级总量 512，同样按 worker 数均分（4 worker 下每进程 128）。
    assert limits["ordinary"].total == 128
    assert limits["auth"].total == 5
    assert limits["transport"].total == 16
    # control 不均分，理由见 test_control_pool_is_not_divided_across_workers。
    assert limits["control"].total == 8


def test_per_user_limits_survive_the_split(monkeypatch: pytest.MonkeyPatch) -> None:
    """每用户上限不随 worker 数缩小。

    nginx 按 blade_token 一致性 hash 分流，同一用户永远落在同一个 worker
    上，那个进程看到的就是他的全部并发。再除以 N 会把限额凭空收紧 N 倍——
    线上实测 4 worker 下 ordinary 从 20 掉到 5，打开一个项目页就被判成
    "request capacity is busy"。
    """
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "4")
    limits = scaled_limits()
    assert limits["ordinary"].per_user == _DEFAULT_LIMITS["ordinary"].per_user == 32
    assert limits["control"].per_user == _DEFAULT_LIMITS["control"].per_user == 2
    assert limits["auth"].per_user is None
    assert limits["transport"].per_user is None


def test_pool_totals_never_scale_to_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    # worker 数超过某个池的容量时，整除会得到 0，那样所有请求都会被拒，
    # 而不是被均分。每个池至少留 1。
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "32")
    limits = scaled_limits()
    assert limits["auth"].total == 1
    assert all(limit.total >= 1 for limit in limits.values())
    assert limits["control"].per_user == 2


@pytest.mark.parametrize("raw", ["", "  ", "abc", "0", "-2"])
def test_invalid_worker_count_falls_back_to_single(monkeypatch: pytest.MonkeyPatch, raw: str) -> None:
    # 非法值不能把配额压成 0；退回单 worker 语义，并对非数字值给出日志。
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", raw)
    assert worker_count() == 1
    assert scaled_limits()["ordinary"] == Limits(512, 32)


def test_admission_limits_env_overrides_pool_totals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """部署可用 env 调池总量，不设即用默认值。"""
    monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)
    monkeypatch.setenv("BLADE_AGENT_HTTP_ADMISSION_LIMITS", "ordinary=1024,control=16")

    limits = scaled_limits()

    assert limits["ordinary"].total == 1024
    assert limits["control"].total == 16
    # 未列出的池不受影响。
    assert limits["auth"].total == 20
    assert limits["transport"].total == 64
    # 每用户上限是产品决策，不能被总量覆盖改掉。
    assert limits["ordinary"].per_user == 32
    assert limits["control"].per_user == 2


def test_admission_limits_env_ignores_unusable_entries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """写错的值不能把限流搞死，只能退回默认。"""
    monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)
    monkeypatch.setenv(
        "BLADE_AGENT_HTTP_ADMISSION_LIMITS",
        "ordinary=abc,control=0,nope=5,transport=-1",
    )

    limits = scaled_limits()

    assert limits["ordinary"].total == 512
    assert limits["control"].total == 8
    assert limits["transport"].total == 64


@pytest.mark.parametrize(
    "pool", sorted(n for n, lim in _DEFAULT_LIMITS.items() if lim.per_user is not None)
)
def test_admission_limits_keep_room_above_the_per_user_cap(
    monkeypatch: pytest.MonkeyPatch, pool: str
) -> None:
    """任何 worker 数下，全局闸门都必须比单用户配额宽。

    线上实测就是这个关系反了：ordinary 总量被均分成 16、per_user 是 20，
    单个用户能占满整个部署的闸门，把自己和所有人的请求都变成 429（#2719）。
    control 也踩过同一个形态：8 worker 下被除成 1，低于自己的 per_user 2，
    容器 healthcheck 被匿名探测挤成 429（#2933）。

    所以这里按池参数化，覆盖每一个设了 per_user 的池——上一版只断言了
    ordinary，control 的同款缺陷才会在生产上待到 #2933 才被发现。worker 数
    也取到 32：均分后低于 per_user 时由下限兜住，不再有"已知边界"。
    """
    limit = _DEFAULT_LIMITS[pool]
    assert limit.per_user is not None
    for workers in (1, 2, 4, 8, 16, 32):
        monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", str(workers))
        scaled = scaled_limits()[pool]
        assert scaled.per_user == limit.per_user
        assert scaled.total > scaled.per_user, (pool, workers, scaled)


def test_control_pool_is_not_divided_across_workers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """control 池不随 worker 数缩小。

    健康探测和匿名探测都不带 blade_token，nginx 一致性 hash 的 key 为空，
    整个部署的这类请求恒定落在同一个 worker 上——均分的前提不成立。线上
    8 worker 下 control 被除成 1，容器自己的 docker healthcheck 被并发的
    /api/version 挤成 429（#2933）。Go 网关的 controlTotal 本来就不缩放。
    """
    for workers in (1, 2, 4, 8, 16, 32):
        monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", str(workers))
        assert scaled_limits()["control"].total == _DEFAULT_LIMITS["control"].total


def test_health_probe_survives_a_burst_of_anonymous_probes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """并发的匿名探测不能把容器自己的健康检查挤掉。

    healthcheck.sh 打的 /api/health、/api/version、/healthz 同属 control 池，
    而它们都不带 blade_token，nginx 一致性 hash 会把整个部署的这类请求送到
    同一个 worker。生产 8 worker 下 control 被除成 1，于是并发 5 个
    /api/version 就有 4 个 429，healthcheck.sh 退出码 22，容器被判 unhealthy
    （#2933）。这里按同样的形态压：先占满一批名额，healthcheck 那一个仍要拿到。
    """
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "8")
    pools = HTTPBudgets()
    probes = [pools.begin("control", "other") for _ in range(4)]
    try:
        assert all(probes), "并发匿名探测本身就不该被拒"
        healthcheck = pools.begin("control", "other")
        assert healthcheck is not None, "健康检查被匿名探测挤掉了"
        healthcheck.close()
    finally:
        for lease in probes:
            if lease is not None:
                lease.close()
        pools.flush_rejections()


def test_env_override_cannot_push_a_pool_below_its_per_user_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """部署级覆盖写太小时，下限仍要守住闸门宽于单用户配额。

    覆盖是运维动作，填错一个数不应该让单用户重新能占满全局闸门。
    """
    monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)
    monkeypatch.setenv("BLADE_AGENT_HTTP_ADMISSION_LIMITS", "ordinary=4,control=1")

    limits = scaled_limits()

    assert limits["ordinary"].total == 33  # per_user 32
    assert limits["control"].total == 3  # per_user 2


def test_raising_a_too_small_override_is_logged(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """抬高运维填小的数字必须留痕。

    静默抬高会让人按自己填的数字去推算实际容量，查起来对不上。
    """
    monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)
    monkeypatch.setenv("BLADE_AGENT_HTTP_ADMISSION_LIMITS", "control=1")

    with caplog.at_level("WARNING", logger="blade_agent.server.http_admission"):
        assert scaled_limits()["control"].total == 3

    messages = [record.getMessage() for record in caplog.records]
    assert any(
        "'control'" in message and "per-user cap" in message for message in messages
    ), messages


def test_no_warning_when_defaults_already_satisfy_the_invariant(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """默认值本来就满足，不该每次取限额都刷一条 warning。"""
    monkeypatch.delenv("BLADE_AGENT_HTTP_ADMISSION_LIMITS", raising=False)
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "8")

    with caplog.at_level("WARNING", logger="blade_agent.server.http_admission"):
        scaled_limits()

    assert not caplog.records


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


@pytest.mark.asyncio
async def test_online_ids_async_probes_everything_in_one_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """批量在线判定只发一次内部请求。

    列表接口被前端每 5 秒轮询，逐台转发（每次都新建 client 和连接）会让
    内部连接数随设备数无界扇出。
    """
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon-worker")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"online": {"d-1": True, "d-2": False}})

    patch_async_client(monkeypatch, httpx.MockTransport(handler))
    registry = DaemonRegistry()

    result = await registry.online_ids_async(["d-1", "d-2", "d-3"])

    assert result == {"d-1": True, "d-2": False, "d-3": False}
    assert len(seen) == 1
    assert seen[0].url.path == "/internal/daemon/online-batch"
    assert seen[0].url.params["daemon_ids"] == "d-1,d-2,d-3"


@pytest.mark.asyncio
async def test_online_ids_async_short_circuits_local_connections(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 本地命中的不算转发；只剩未命中的那些才问 daemon worker。
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon-worker")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"online": {"d-2": True}})

    patch_async_client(monkeypatch, httpx.MockTransport(handler))
    registry = DaemonRegistry()
    registry._connections["local"] = object()  # 只验证短路，不构造完整连接

    result = await registry.online_ids_async(["local", "d-2"])

    assert result == {"local": True, "d-2": True}
    assert len(seen) == 1
    assert seen[0].url.params["daemon_ids"] == "d-2"


@pytest.mark.asyncio
async def test_one_user_is_bounded_by_its_own_allowance_not_the_pool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Python 侧只拦单用户配额，不拦普通请求总量。

    历史症状：192.168.130.220 上 4 worker 时 ordinary 总量被均分成 16，
    per_user 却是 20，单个用户能占满整个部署的闸门，把自己和别人的请求
    全变成 429。现在普通请求的总量闸门交给 Go 网关（那边不按 worker 缩放），
    Python 只保留每用户上限，两层不再叠出一个比单用户配额还小的值。
    """
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "4")
    pools = HTTPBudgets()
    per_user = pools.limits["ordinary"].per_user
    assert per_user == 32
    assert pools.limits["ordinary"].total == 128

    leases = []
    for _ in range(per_user):
        lease = pools.begin("ordinary", route_family="agent-board")
        assert lease is not None
        assert lease.admit("u1"), "配额内不应被拒"
        leases.append(lease)

    # 第 per_user+1 个请求被自己的配额拦住（不是全局闸门）。
    lease = pools.begin("ordinary", route_family="agent-board")
    assert lease is not None, "总量不应在这时就拒"
    assert not lease.admit("u1"), "超过 per_user 应被单用户配额拒"
    lease.close()

    # 另一个用户仍有配额。
    other = pools.begin("ordinary", route_family="agent-board")
    assert other is not None
    assert other.admit("u2")
    other.close()

    pools.flush_rejections()
    for item in leases:
        item.close()
