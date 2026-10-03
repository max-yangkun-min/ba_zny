"""HTTP 层指标中间件的行为测试。

两个不变量值得单独锁住：中间件对响应必须完全透明（它包了 send，包错就会改变
每个响应），以及被拒的请求也要计入（这正是运维最需要看到的失败）。
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from blade_agent.server.http_metrics import HTTPMetrics
from blade_agent.server.observability import render_prometheus_metrics

pytestmark = [pytest.mark.anyio, pytest.mark.usefixtures("offline_app_runtime")]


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


async def test_forwarded_status_is_bounded_in_route_counter():
    from blade_agent.server.http_metrics import mark_upstream_status

    async def app(scope, receive, send):
        mark_upstream_status()
        await send({"type": "http.response.start", "status": 451, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    sample = (
        'blade_agent_http_requests_total{method="GET",'
        'route="other",status="4xx"}'
    )
    before = sample_value(metrics_text(), sample) or 0
    await invoke(app, path="/app-proxy/myapp/x")
    assert sample_value(metrics_text(), sample) == before + 1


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


async def test_endpoint_metric_stays_within_the_gateway_scrape_cap():
    """锁住暴露体体积预算。

    超限不会在本进程报错：Go 网关（ba/internal/metrics/python.go）把超过
    maxPythonMetricsBytes 的 worker 整体丢弃，所有 Python 指标一起从 /metrics
    消失。所以只能在这里拦住——改 bucket 或标签时这个用例会先红。
    """
    from blade_agent.server.observability import _http_endpoint_duration

    # 与 ba/internal/metrics/python.go 的 maxPythonMetricsBytes 一致。
    cap_mib = 8.0
    # Go 网关拒收整个暴露体，而不只是新指标，所以要给其余指标留出余量。
    budget_mib = 6.0

    # _upper_bounds 已包含 +Inf，bucket 行数就是它的长度，不要再 +1。
    buckets = len(_http_endpoint_duration._upper_bounds)
    # 每组合的样本行：每个 bucket 一行，加 _sum/_count/_created。
    lines_per_combination = buckets + 3
    # 每行实测约 150 字节（endpoint 模板 + method + status + le 都不短）。
    # 这个数是反推出来的，不是拍的：14 bucket 的配置实测 8.4 MiB、6 bucket 实测
    # 5.2 MiB，两者都反推回 ~150 字节/行。改成 61 会让用例失去拦截能力（加回
    # 14 bucket 也能通过），所以不要把它改小。
    bytes_per_line = 150
    # 从实际注册路由推导，不让新加的 Registry/Hub 透传点悄悄逃过预算。
    from blade_agent.server.app import create_app
    from blade_agent.server.http_metrics import _STATUS_CLASSES

    app = create_app()
    while not hasattr(app, "routes"):
        app = getattr(app, "app", None) or getattr(app, "other_asgi_app", None)
        assert app is not None
    route_methods = {
        (route.path, method)
        for route in app.routes
        for method in (getattr(route, "methods", None) or ())
    }
    forwarding = {
        (path, method)
        for path, method in route_methods
        if path.startswith(("/app-proxy", "/api-registry", "/api/registry", "/api/workflows"))
        or "/hub/kb" in path
    }
    # 平台自己的每条接口通常只产生少数固定状态码。
    statuses_per_endpoint = 6
    platform_combinations = (len(route_methods) - len(forwarding)) * statuses_per_endpoint
    # 透传接口同时可能产生平台本地错误和任意上游状态分级，两边分别预算。
    proxy_combinations = len(forwarding) * len(_STATUS_CLASSES)
    proxy_local_combinations = len(forwarding) * statuses_per_endpoint

    combinations = platform_combinations + proxy_combinations + proxy_local_combinations
    estimated_mib = combinations * lines_per_combination * bytes_per_line / 1024 / 1024

    assert estimated_mib < budget_mib, (
        f"估算暴露体积 {estimated_mib:.2f} MiB 超过预算 {budget_mib} MiB"
        f"（网关上限 {cap_mib} MiB 且超限会丢弃整个 worker 的指标）。"
        f"当前 bucket 数 {buckets}、每组合 {lines_per_combination} 行，"
        f"平台侧 {platform_combinations} 组合 + 代理上游 {proxy_combinations} 组合"
        f" + 代理本地 {proxy_local_combinations} 组合。"
    )

    # 反向断言：若代理侧改回保留注册表精确码，这个预算会被击穿。这条是上面那个
    # 上界之所以成立的理由，不是多余的重复。
    from blade_agent.server.http_metrics import _KNOWN_STATUSES

    if_registry_applied = (
        platform_combinations
        + proxy_local_combinations
        + len(forwarding) * len(_KNOWN_STATUSES)
    ) * lines_per_combination * bytes_per_line / 1024 / 1024
    assert if_registry_applied > budget_mib, (
        "代理侧若保留注册表精确码本应超预算；这条断言失效说明上面的上界推导需要重算"
    )


def test_status_label_is_bounded_for_proxied_applications():
    """status 标签取值必须有界，否则暴露体预算不成立。

    /app-proxy/{label} 与 /app-proxy/{label}/{path:path} 把用户应用返回的状态码
    原样透传（session_port_proxy），所以状态码不是我们能控制的输入。直接拿它当标
    签，一个会变状态码的应用就能为每个码新开一整组 bucket 行，把暴露体推过网关的
    8 MiB 上限——而超限是静默丢弃整个 worker 的指标。
    """
    from blade_agent.server.http_metrics import _KNOWN_STATUSES, status_label

    # 注册表里的码一律保持原样：这个指标带 status 就是为了区分 401 / 404 / 422，
    # 而且短名单会在某个 handler 开始返回 415 / 416 / 501 / 重定向时静默降级。
    for code in (200, 301, 302, 307, 308, 404, 415, 416, 422, 501, 503):
        assert status_label(code) == str(code), code
    # 499 不在 IANA 注册表里，但本服务会返回（session_route_proxy）。
    assert status_label(499) == "499"

    # 用户应用返回的任意码收敛到分级，不新开 series。
    # 注册表之外的码收敛到分级，不新开 series。
    assert status_label(419) == "4xx"
    assert status_label(599) == "5xx"
    assert status_label(299) == "2xx"

    # 上游产生的响应一律只留分级：状态码由对方决定，保留精确码会让一个上游就能
    # 遍历整张注册表，把逐接口直方图的 bucket 组数撑爆。
    for code in (200, 404, 415, 501):
        assert status_label(code, upstream=True) == f"{code // 100}xx", code
    assert status_label(999, upstream=True) == "other"

    # 超出 HTTP 状态码范围的一律归一。
    assert status_label(0) == "other"
    assert status_label(999) == "other"

    # 取值总数有界，且远小于「601 模板 × 每接口若干状态」的预算假设。
    reachable = {status_label(code) for code in range(-10, 1000)}
    assert reachable <= {str(c) for c in _KNOWN_STATUSES} | {
        "1xx", "2xx", "3xx", "4xx", "5xx", "other",
    }
    assert len(reachable) <= len(_KNOWN_STATUSES) + 6

    # route 族计数器与逐接口直方图共用这个有界标签规则。


def test_proxy_method_count_matches_the_proxy_routes():
    """预算里的代理方法数必须跟着真实路由走，不能各写一份。

    多一个方法就多一批 bucket 组；这个数只出现在预算推导里，漂了不会有任何现象。
    """
    from blade_agent.server.http_metrics import _PROXY_METHOD_COUNT
    from blade_agent.server.routes.session_port_proxy import _PROXY_METHODS

    assert _PROXY_METHOD_COUNT == len(_PROXY_METHODS)


def test_frontend_config_is_a_real_endpoint_not_a_catch_all():
    """固定前缀下的真实接口不能被当成兜底，否则它拿不到任何逐接口可见性。

    `/frontend_config/{file_path:path}` 长得像兜底，其实是四个真实 handler
    （OPTIONS/GET/PUT/DELETE）共用的模板，只匹配该前缀内的路径。归到 catch-all
    会让它的请求全部变成 `unrouted:`，再被面板的 EP_REAL 过滤掉。
    """
    from blade_agent.server.http_metrics import _CATCH_ALL_PATHS, endpoint_label

    class _Route:
        def __init__(self, path):
            self.path = path

    template = "/frontend_config/{file_path:path}"
    assert template not in _CATCH_ALL_PATHS
    assert endpoint_label({"route": _Route(template)}, "other") == template


async def test_only_forwarded_status_is_collapsed_on_the_same_route(monkeypatch):
    """同一路由的本地拒绝保留精确码，透传状态码才折叠。"""
    from blade_agent.server import http_metrics

    seen: list[tuple[str, str]] = []
    monkeypatch.setattr(
        http_metrics, "observe_http_endpoint",
        lambda endpoint, method, status, duration: seen.append((endpoint, status)),
    )

    def _app_with_status(code: int, *, forwarded: bool):
        async def app(scope, receive, send):
            if forwarded:
                http_metrics.mark_upstream_status()
            await send(
                {
                    "type": "http.response.start",
                    "status": code,
                    "headers": [(b"content-type", b"application/json")],
                }
            )
            await send({"type": "http.response.body", "body": b"{}"})

        return app

    path = "/app-proxy/myapp/x"
    await invoke(_app_with_status(503, forwarded=False), path=path)
    await invoke(_app_with_status(503, forwarded=True), path=path)
    await invoke(_app_with_status(401, forwarded=False), path=path)
    await invoke(_app_with_status(451, forwarded=True), path=path)
    await invoke(_app_with_status(413, forwarded=False), path=path)

    assert [status for _, status in seen] == ["503", "5xx", "401", "4xx", "413"]


async def test_hub_passthrough_marks_the_response_status(monkeypatch):
    import httpx
    from fastapi import HTTPException

    from blade_agent.server import http_metrics
    from blade_agent.server.routes.hub_kb import _passthrough

    seen: list[str] = []
    monkeypatch.setattr(
        http_metrics, "observe_http_endpoint",
        lambda endpoint, method, status, duration: seen.append(status),
    )

    async def app(scope, receive, send):
        try:
            _passthrough(httpx.Response(503, text="Hub unavailable"))
        except HTTPException as exc:
            await send({"type": "http.response.start", "status": exc.status_code, "headers": []})
            await send({"type": "http.response.body", "body": b""})

    await invoke(app, path="/api/sessions/s1/hub/kb")

    assert seen == ["5xx"]


async def test_upstream_marker_survives_a_child_handler_task(monkeypatch):
    from blade_agent.server import http_metrics

    seen: list[str] = []
    monkeypatch.setattr(
        http_metrics, "observe_http_endpoint",
        lambda endpoint, method, status, duration: seen.append(status),
    )

    async def app(scope, receive, send):
        async def handler():
            http_metrics.mark_upstream_status()
            await send({"type": "http.response.start", "status": 451, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        await asyncio.create_task(handler())

    await invoke(app, path="/api/registry/resources")

    assert seen == ["4xx"]


def test_endpoint_metric_keeps_a_bucket_for_slow_but_finite_requests():
    """仍要保留一个覆盖慢请求的有限 bucket。

    长连接已经不打点了（见下面的用例），但普通接口也可能持续几秒到十几秒。
    若最高有限上界停在很低的量级，这类请求会全部落进 +Inf，
    histogram_quantile 把 p95 钳在最高有限上界，面板就看不到它本来要暴露的长尾。
    """
    from blade_agent.server.observability import _http_endpoint_duration

    bounds = [b for b in _http_endpoint_duration._upper_bounds if b != float("inf")]
    assert max(bounds) >= 10, (
        f"最高有限 bucket 是 {max(bounds)}s，盖不住慢接口；p95 会被钳住。"
    )


async def test_socketio_long_polling_is_not_recorded_as_endpoint_latency():
    """Socket.IO 长轮询不计入逐接口耗时。

    它的时长是连接寿命（ping_interval 60s，见 app.py）而不是接口延迟，记进去会
    同时拉偏平均值和分位数，而面板无法区分二者。route 族指标仍然记录它，所以
    「谁占着连接」依旧看得到。
    """
    from blade_agent.server.app import create_app

    app = create_app()
    messages: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        messages.append(message)

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/socket.io/",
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

    body = metrics_text()
    # 新指标里不应出现任何 socketio 形状的 endpoint 值。
    for line in body.splitlines():
        if line.startswith("blade_agent_http_endpoint_duration_seconds"):
            assert "socketio" not in line, line
    # route 族仍然记录，连接占用情况不会丢。
    assert 'route="socketio"' in body


async def test_streaming_responses_are_not_recorded_as_endpoint_latency():
    """SSE 同样按长连接处理。

    流式路由是普通 APIRoute，路径上看不出它与 JSON 接口的区别，所以按
    content-type 识别：这样新增 SSE 端点不需要同步维护名单。
    """

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/event-stream")],
            }
        )
        await send(
            {"type": "http.response.body", "body": b"data: x\n\n", "more_body": True}
        )

    before = _endpoint_sample_total()
    await invoke(app, path="/api/agent-board/projects/p1/board-tasks/t1/events")
    assert _endpoint_sample_total() == before, "SSE 不应进入逐接口指标"

    # 对照：同样路径但普通 JSON 响应必须照常记录，说明拦截的是流式而不是路径。
    async def json_app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"application/json")],
            }
        )
        await send({"type": "http.response.body", "body": b"{}"})

    router_app = _router_with(
        "/api/agent-board/projects/{project_id}/board-tasks/{task_id}/events", json_app
    )
    before = _endpoint_sample_total()
    await invoke(router_app, path="/api/agent-board/projects/p1/board-tasks/t1/events")
    assert _endpoint_sample_total() > before, "非流式响应必须照常记录"


def _router_with(path: str, handler) -> Any:
    """把一个 handler 挂到真实路由表上，让 scope["route"] 能被 Starlette 填充。"""
    from starlette.applications import Starlette
    from starlette.routing import Route

    async def endpoint(request):
        messages: list[dict] = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            messages.append(message)

        await handler(request.scope, receive, send)
        from starlette.responses import Response

        return Response()

    return Starlette(routes=[Route(path, endpoint)])


def _endpoint_sample_total() -> float:
    """逐接口指标当前的总计数（所有 endpoint/method/status 求和）。"""
    total = 0.0
    for line in metrics_text().splitlines():
        if line.startswith("blade_agent_http_endpoint_duration_seconds_count"):
            total += float(line.rsplit(" ", 1)[1])
    return total


def _socketio_sample_count() -> float:
    """socketio 族当前的请求计数总和。"""
    for line in metrics_text().splitlines():
        if (
            line.startswith("blade_agent_http_requests_total{")
            and 'route="socketio"' in line
        ):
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
        if (
            line.startswith("blade_agent_http_requests_total{")
            and f'route="{route}"' in line
        ):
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


def test_endpoint_label_uses_the_route_template():
    """命中路由时用模板，而不是原始路径。"""
    from blade_agent.server.http_metrics import endpoint_label

    class _Route:
        path = "/api/sessions/{session_id}/messages"

    assert (
        endpoint_label({"route": _Route()}, "sessions")
        == "/api/sessions/{session_id}/messages"
    )


def test_endpoint_label_falls_back_to_the_route_family():
    """拿不到模板时退回路由族，不能退化成原始路径。"""
    from blade_agent.server.http_metrics import endpoint_label

    class _Route:
        path = "/api/{full_path:path}"

    # 路由表里根本没有（Socket.IO 轮询、准入拒绝、未匹配）。用前缀区分，
    # 避免与真实存在的同名路由模板混淆。
    assert endpoint_label({}, "socketio") == "unrouted:socketio"
    assert endpoint_label({"route": None}, "other") == "unrouted:other"
    # 兜底路由：模板本身不表达是哪个接口，继续用族。
    assert endpoint_label({"route": _Route()}, "other") == "unrouted:other"


def test_endpoint_label_excludes_every_catch_all_route():
    """所有 catch-all 模板都必须排除，漏一个就多一个巨大的混淆桶。"""
    from blade_agent.server.http_metrics import _CATCH_ALL_PATHS, endpoint_label

    class _Route:
        def __init__(self, path):
            self.path = path

    assert len(_CATCH_ALL_PATHS) >= 3
    for path in _CATCH_ALL_PATHS:
        assert endpoint_label({"route": _Route(path)}, "other") == "unrouted:other", (
            path
        )


async def test_session_ids_do_not_become_endpoint_labels():
    """这是本指标存在的全部意义：模板化后基数不能跟请求次数走。

    用原始路径做标签时每来一个新 session 就永久多一条 series，
    Prometheus 会在真实流量下被撑爆。
    """
    from blade_agent.server.app import create_app

    app = create_app()

    async def hit(path):
        messages: list[dict] = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            messages.append(message)

        scope = {
            "type": "http",
            "method": "GET",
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

    await hit("/api/sessions/endpoint-probe-one/messages")
    await hit("/api/sessions/endpoint-probe-two/messages")

    body = metrics_text()
    # 两个不同 session 归入同一条模板 series。
    assert 'endpoint="/api/sessions/{session_id}/messages"' in body
    assert "endpoint-probe-one" not in body
    assert "endpoint-probe-two" not in body


async def test_unmatched_paths_are_not_reported_as_an_endpoint():
    """兜底路由不能以自身模板入账。

    ``/api/{full_path:path}`` 接住所有未命中路径，若按模板记就会变成
    一整个巨大的桶，把真实接口分布盖住。
    """
    from blade_agent.server.app import create_app

    app = create_app()
    messages: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        messages.append(message)

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/unmatched-probe-xyz",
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

    body = metrics_text()
    # 兜底路由与未匹配路径都带上 unrouted: 前缀，面板能按前缀过滤掉。
    assert "unmatched-probe-xyz" not in body
    assert 'endpoint="/api/{full_path:path}"' not in body
    assert 'endpoint="unrouted:other"' in body


async def test_endpoint_metric_records_non_success_status():
    """非 200 也要按状态码分开：慢的 401 和慢的 200 是两回事。"""
    from blade_agent.server.app import create_app

    app = create_app()
    messages: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        messages.append(message)

    scope = {
        "type": "http",
        "method": "GET",
        # 未鉴权时会返回 401/403，正好验证非 2xx 落到独立标签。
        "path": "/api/sessions/status-probe/messages",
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

    status = [m["status"] for m in messages if m["type"] == "http.response.start"][0]
    assert status != 200, "用例前提是这条请求不是 200，鉴权配置变了要一起改"

    body = metrics_text()
    assert (
        'endpoint="/api/sessions/{session_id}/messages"' in body
        and f'status="{status}"' in body
    ), body
