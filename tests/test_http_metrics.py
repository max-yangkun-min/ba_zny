"""HTTP 层指标中间件的行为测试。

两个不变量值得单独锁住：中间件对响应必须完全透明（它包了 send，包错就会改变
每个响应），以及被拒的请求也要计入（这正是运维最需要看到的失败）。
"""

from __future__ import annotations

import pytest

from blade_agent.server.http_metrics import HTTPMetrics
from blade_agent.server.observability import render_prometheus_metrics

pytestmark = pytest.mark.anyio


def metrics_text() -> str:
    return render_prometheus_metrics().decode()


def sample_value(body: str, prefix: str) -> float | None:
    """返回第一行以 prefix 开头的样本值。"""
    for line in body.splitlines():
        if line.startswith(prefix):
            return float(line.rsplit(" ", 1)[1])
    return None


async def invoke(app, path="/api/search", method="GET"):
    """跑一次中间件并返回 (messages, status)。"""
    messages: list[dict] = []

    async def receive():
        return {"type": "http.request"}

    async def send(message):
        messages.append(message)

    scope = {"type": "http", "method": method, "path": path, "headers": []}
    await HTTPMetrics(app)(scope, receive, send)
    statuses = [m["status"] for m in messages if m["type"] == "http.response.start"]
    return messages, statuses[0]


async def test_middleware_is_transparent_to_the_response():
    """响应必须原样透传：中间件只观察，不改写。"""

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 418,
                "headers": [(b"x-test", b"value")],
            }
        )
        await send({"type": "http.response.body", "body": b"teapot"})

    messages, status = await invoke(app)
    assert status == 418
    assert messages[-1]["body"] == b"teapot"
    start = next(m for m in messages if m["type"] == "http.response.start")
    assert (b"x-test", b"value") in start["headers"]


async def test_records_status_and_route_family():
    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 404, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    before = _route_sample_total("workspace-transfer")
    await invoke(app, path="/api/sessions/abc-123/files/x.png")
    assert _route_sample_total("workspace-transfer") == before + 1
    assert (
        'blade_agent_http_requests_total{method="GET",route="workspace-transfer",status="404"}'
        in metrics_text()
    )


async def test_index_and_document_have_distinct_families():
    """逐字路径不能各自成表：标签基数必须只跟路由族数量走。"""

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    await invoke(app, path="/api/sessions/session-one/files/a.png")
    await invoke(app, path="/api/sessions/session-two/files/b.png")
    body = metrics_text()
    # 两个不同 session 归入同一个标签值，计数累加。
    assert 'route="workspace-transfer"' in body
    assert "session-one" not in body
    assert "session-two" not in body


async def test_in_flight_returns_to_zero_after_completion():
    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    await invoke(app)
    assert sample_value(metrics_text(), "blade_agent_http_in_flight_requests") == 0.0


async def test_in_flight_is_decremented_when_the_handler_raises():
    """异常路径也必须释放在途计数，否则 gauge 会被永久抬高。"""

    async def app(scope, receive, send):
        raise RuntimeError("handler exploded")

    with pytest.raises(RuntimeError):
        await invoke(app)
    assert sample_value(metrics_text(), "blade_agent_http_in_flight_requests") == 0.0


async def test_failed_request_is_still_counted():
    """抛异常的请求按 500 计数：这是最需要被看到的一类失败。"""

    async def app(scope, receive, send):
        raise RuntimeError("handler exploded")

    with pytest.raises(RuntimeError):
        await invoke(app, path="/api/projects")
    body = metrics_text()
    assert 'route="projects"' in body
    assert 'status="500"' in body


async def test_websocket_scopes_pass_through_untouched():
    """WebSocket 是长连接，记录成请求时长会把连接寿命当成延迟。"""
    seen = []

    async def app(scope, receive, send):
        seen.append(scope["type"])

    async def receive():
        return {}

    async def send(message):
        pass

    before = _socketio_sample_count()
    await HTTPMetrics(app)({"type": "websocket", "path": "/socket.io/"}, receive, send)
    assert seen == ["websocket"]
    # 对比前后计数而不是断言标签不存在：registry 是进程全局的，同 worker 里任何
    # 另一个测试都会注册 socketio 标签，断言“不存在”会变成depends-on-执行顺序的
    # 脆弱用例（在 CI 分片里就翻过车）。
    assert _socketio_sample_count() == before


def _socketio_sample_count() -> float:
    """socketio 族当前的请求计数总和。"""
    for line in metrics_text().splitlines():
        if line.startswith("blade_agent_http_requests_total{") and 'route="socketio"' in line:
            return float(line.rsplit(" ", 1)[1])
    return 0.0


async def test_socketio_polling_is_counted_by_the_real_app():
    """Socket.IO 的 HTTP 轮询必须被计数。

    Socket.IO 由 ``socketio.ASGIApp`` 直接分发、不经过 FastAPI 中间件链，所以
    ``HTTPMetrics`` 必须挂在最外层 ASGI 链上。挂在 ``add_middleware`` 会让最繁忙的
    一类长轮询流量整类消失——接口不报错、target 健康，只是数字偏小。
    """
    from blade_agent.server.app import create_app

    app = create_app()

    async def invoke(path, method):
        messages: list[dict] = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            messages.append(message)

        scope = {
            "type": "http",
            "method": method,
            "path": path,
            "headers": [],
            "query_string": b"",
            "server": ("test", 80),
            "client": ("127.0.0.1", 1),
            "scheme": "http",
            "root_path": "",
            "http_version": "1.1",
            "asgi": {"version": "3.0"},
        }
        await app(scope, receive, send)

    before = _route_sample_total("socketio") + _route_sample_total("search")
    await invoke("/socket.io/", "GET")
    await invoke("/api/search", "GET")
    after = _route_sample_total("socketio") + _route_sample_total("search")

    # 用增量而不是绝对计数：registry 是进程全局的，同 worker 里其他测试也会给这两个
    # 路由族加数，写死绝对值会让用例依赖执行顺序（CI 分片里已经因此翻过一次车）。
    assert after - before == 2, (
        f"两次请求应各记一次，实际增加了 {after - before} 次："
        "路由挂在最外层不能把业务请求重复计一次"
    )


def _route_sample_total(route: str) -> float:
    """某个 route 族在所有状态码上的请求计数总和。"""
    total = 0.0
    for line in metrics_text().splitlines():
        if line.startswith("blade_agent_http_requests_total{") and f'route="{route}"' in line:
            total += float(line.rsplit(" ", 1)[1])
    return total


async def test_extension_method_is_bounded():
    """扩展 method 必须收敛，不能让未鉴权流量撑大标签基数。

    中间件在鉴权之前运行，而 HTTP 语法允许任意 token 作为 method，所以直接
    用 r.Method 做标签就是一条未鉴权请求一列永久序列。与 Go 侧
    MethodLabel 保持同一组取值。
    """

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    for method in ("FOOA1", "FOOA2", "XYZZY9", "M-SEARCH"):
        await invoke(app, path="/api/search", method=method)

    body = metrics_text()
    for method in ("FOOA1", "FOOA2", "XYZZY9", "M-SEARCH"):
        assert f'method="{method}"' not in body, f"{method} 变成了标签值"
    assert 'method="other"' in body


def test_method_label_keeps_standard_methods():
    from blade_agent.server.http_metrics import method_label

    for method in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"):
        assert method_label(method) == method
    assert method_label("") == "unknown"
    assert method_label("BREW") == "other"
