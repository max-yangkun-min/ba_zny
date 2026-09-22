"""ASGI middleware recording HTTP-layer Prometheus metrics.

Deliberately pure ASGI rather than ``BaseHTTPMiddleware``: the latter wraps every
response body in its own streaming queue, which adds a task and a copy per
chunk to a hot path that already carries Socket.IO and SSE traffic. This
middleware only observes the messages already flowing through, so it adds no
buffering and no extra task.

It is registered outermost in ``create_app`` so it covers the admission
rejections, CORS responses and Socket.IO polling that inner layers produce or
bypass. Counting inside the router instead would miss a request rejected before
routing, which is exactly the failure an operator needs to see.
"""

from __future__ import annotations

import time
from http import HTTPStatus
from typing import Any

from .http_admission import request_route_family
from .observability import (
    observe_http_endpoint,
    observe_http_in_flight,
    observe_http_request,
)

Scope = dict[str, Any]
Message = dict[str, Any]

# Catch-all routes match any unmatched path, so their template says nothing
# about which interface was called: ``/api/{full_path:path}`` is the API 404
# handler and ``/{full_path:path}`` is the SPA fallback that also swallows
# static assets and mistyped URLs. Labelling them with their own template would
# create one huge bucket that hides the real distribution, so they fall back to
# the route family instead.
_CATCH_ALL_PATHS = frozenset(
    {
        "/api/{full_path:path}",
        "/{full_path:path}",
        "/app-proxy/{label}/{path:path}",
    }
)
# 注意 `/frontend_config/{file_path:path}` 不在上面：它看着像兜底，其实是固定前缀
# 下四个真实 handler（OPTIONS/GET/PUT/DELETE）共用的模板，只匹配该前缀内的路径。
# 归到 catch-all 会让它的请求全部变成 `unrouted:`，被面板的 EP_REAL 过滤掉，这个
# 接口就再也拿不到逐接口可见性了。它的模板和其它保留的 `{...:path}` 路由一样有界。

# Prefix for requests that never reached the router (Socket.IO polling,
# admission rejections, unmatched paths), so they are never mistaken for a real
# route template. Panels label interface latency and should filter these out
# with ``endpoint!~"^unrouted:"``: a WebSocket long-poll held open for 60s is
# transport behaviour, not interface latency, and mixing it in distorts both the
# average and the percentiles.
_UNROUTED_PREFIX = "unrouted:"

# Socket.IO's HTTP polling lives here. It is a long-lived transport: the server
# holds the request open until there is something to deliver (ping_interval is
# 60s, see app.py), so its duration is connection lifetime rather than request
# latency.
_LONG_LIVED_PATH_PREFIXES = ("/socket.io",)

# Server-sent events are the other long-lived shape. Detected by media type
# rather than by route so a new SSE endpoint is covered without touching this
# list: the streaming routes are ordinary APIRoutes (agent-board export,
# solution-layout assets, env checks) and nothing in the path distinguishes
# them from a normal JSON API.
_STREAMING_MEDIA_TYPES = (b"text/event-stream",)


def _is_long_lived_path(path: str) -> bool:
    return path.startswith(_LONG_LIVED_PATH_PREFIXES)


def _is_streaming_response(message: Message) -> bool:
    """True if this ``http.response.start`` announces a streaming body."""
    for name, value in message.get("headers") or []:
        if (
            name.lower() == b"content-type"
            and value.split(b";")[0].strip() in _STREAMING_MEDIA_TYPES
        ):
            return True
    return False


# The fixed set of method label values. The HTTP grammar allows any token as a
# method, and this middleware runs before authentication, so a caller can send
# unlimited distinct extension methods; using the raw method as a label would
# create a permanent series per token per route. Kept in sync with the Go
# gateway's MethodLabel so both layers report the same buckets.
_KNOWN_METHODS = frozenset(
    {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"}
)


def method_label(method: str) -> str:
    """Reduce a request method to a bounded label value."""
    if method in _KNOWN_METHODS:
        return method
    if not method:
        return "unknown"
    return "other"


# The status label is bounded by source, not by one global allowlist, because
# the two sources have opposite requirements.
#
# Platform responses are ours: telling 401 from 404 from 422 is the whole reason
# this metric carries a status, and a hand-written short list would silently
# downgrade a code the moment some handler starts returning it (415, 416, 501,
# the redirects). So platform statuses keep the registered set verbatim -- fixed
# and enumerable, and every real status stays distinct.
#
# Forwarded responses are not ours. The app-proxy, skill-registry and Hub routes
# all return an upstream status verbatim, across many methods and templates.
# Applying the registry there would let one upstream cycle roughly 63 labels and
# mint a full set of histogram buckets for each, on top of the ~5.2 MiB the
# platform routes already use -- overrunning the 6 MiB the scrape-budget test
# reserves and moving the exposition toward the gateway's 8 MiB cutoff, where
# the whole worker's Python metrics disappear, silently.
#
# The exact code someone else's service returned is not something this dashboard
# can interpret anyway; the class already answers the only question we ask of it
# ("is the upstream failing"). So forwarded statuses collapse to their class,
# which bounds that side to six values no matter what the upstream does.
# 499 is nginx's "client closed request": not registered with IANA, but this
# server returns it (see session_route_proxy), so it belongs in the platform set.
_KNOWN_STATUSES = frozenset(int(code) for code in HTTPStatus) | {499}

# Requests whose status is produced upstream rather than by this server. Four
# families forward an upstream code verbatim:
#
#   /app-proxy/...        a user's published application (session_port_proxy)
#   /api/registry/...     the skill registry (routes/registry.py, and the
#   /api-registry/...     `installed` pair in routes/resources.py)
#   /api/workflows...     the Hub workflow proxy (routes/resources.py)
#   .../hub/kb...         the Hub knowledge base (routes/hub_kb.py)
#
# registry.py registers every handler under BOTH registry prefixes, and
# `/api-registry` is the legacy one: no production nginx forwards it (see
# `ba/internal/server/frontend_test.go` and `agent/api/resources/registry.ts`),
# so requests that actually reach this server use `/api/registry`. Listing only
# the legacy form classified nothing in production -- the exact defect this
# family was added to prevent.
#
# Everything but the Hub KB routes is recognisable from the request path, which
# is what we have before routing. The Hub KB routes are not: their path carries
# a session id, so only the route template has a stable prefix. Both are checked
# -- whichever is available identifies the same thing.
#
# **Adding a route that forwards an upstream status means adding it here.**
# Nothing fails if you forget: the exposition just grows quietly until the
# gateway drops the worker.
_UPSTREAM_PATH_PREFIXES = (
    "/app-proxy",
    "/api-registry",
    "/api/registry",
    "/api/workflows",
)
_UPSTREAM_TEMPLATE_PREFIXES = ("/api/sessions/{session_id}/hub/",)


# The complete set a collapsed status can take. Named so the scrape-budget test
# can bound the proxied side by construction instead of restating the number.
_STATUS_CLASSES = frozenset({"1xx", "2xx", "3xx", "4xx", "5xx", "other"})

# `_PROXY_METHODS` in session_port_proxy; the count is what the budget depends
# on, and duplicating the list here would be one more thing to keep in sync.
_PROXY_METHOD_COUNT = 7


def _status_class(status: int) -> str:
    """Collapse a status to its class, or ``other`` outside 100-599."""
    if 100 <= status <= 599:
        return f"{status // 100}xx"
    return "other"


def is_upstream_owned(path: str, route_template: str | None) -> bool:
    """True if the response status was produced upstream, not by this server."""
    if path.startswith(_UPSTREAM_PATH_PREFIXES):
        return True
    return bool(route_template) and route_template.startswith(
        _UPSTREAM_TEMPLATE_PREFIXES
    )


def status_label(status: int, *, upstream: bool = False) -> str:
    """Reduce a response status to a bounded label value.

    ``upstream`` marks a status this server forwarded rather than produced,
    which bounds it to its class. Platform statuses keep every registered code.
    """
    if upstream:
        return _status_class(status)
    if status in _KNOWN_STATUSES:
        return str(status)
    return _status_class(status)


def endpoint_label(scope: Scope, route_family: str) -> str:
    """Return the matched route template, or a distinguishable fallback.

    Starlette fills ``scope["route"]`` only once routing has succeeded, so this
    is read after the response has been produced. Anything that never reaches
    the router (Socket.IO polling, admission rejections, requests the router
    could not match at all) has no route, and falls back to a prefixed value.

    The template is used rather than the raw path on purpose: the raw path is
    unbounded, so using it would mint a new series per session id or file name.

    The fallback is prefixed rather than reusing the bare family name so the two
    are not confusable. Without the prefix, a request with no route and a real
    route template that happens to be named ``socketio`` would produce the same
    label value, and the endpoint panel could not drop the long-lived transports
    (Socket.IO polling, SSE) that have no business being read as interface
    latency.
    """
    route = scope.get("route")
    path = getattr(route, "path", None)
    if not path:
        return f"{_UNROUTED_PREFIX}{route_family}"
    if path in _CATCH_ALL_PATHS:
        # A catch-all is by definition the unknown bucket; reporting its own
        # template would imply we know which interface it was.
        return f"{_UNROUTED_PREFIX}{route_family}"
    return path


class HTTPMetrics:
    """Records duration, status and in-flight count for every HTTP request."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            # Lifespan and websocket scopes pass through untouched: a websocket
            # is long-lived, so a duration histogram would record connection
            # lifetime rather than request latency, and there is no status code.
            await self.app(scope, receive, send)
            return

        route = request_route_family(scope)
        method = method_label(scope.get("method", ""))
        started = time.monotonic()
        # A response can be sent without an explicit status; the ASGI default is
        # 200. `response_started` separates a real 200 from the case where the
        # handler raised before sending anything, which must not be reported as
        # a success.
        status = 200
        response_started = False
        path = scope.get("path", "")
        long_lived = _is_long_lived_path(path)
        observe_http_in_flight(1)

        async def send_with_status(message: Message) -> None:
            nonlocal status, response_started, long_lived
            if message["type"] == "http.response.start":
                status = int(message.get("status", 200))
                response_started = True
                long_lived = long_lived or _is_streaming_response(message)
            await send(message)

        try:
            await self.app(scope, receive, send_with_status)
        except BaseException:
            # A handler that raises never sends a response, so without this the
            # request would be counted as the default 200 — hiding exactly the
            # failures an operator is looking for. Record it as 500, then
            # re-raise so the server's own error handling is unchanged.
            if not response_started:
                status = 500
            raise
        finally:
            observe_http_in_flight(-1)
            duration = time.monotonic() - started
            # 旧的 route 族计数器保持原始状态码：它的标签契约先于本 PR 存在，既有
            # 面板和告警按精确码选择，改了会静默失配。它按 route 族聚合、每个组合只
            # 占一行，所以基数压力远小于逐接口直方图；那一侧的既有暴露另行跟踪。
            observe_http_request(route, method, str(status), duration)
            # 长连接（Socket.IO 轮询、SSE 流）不进逐接口指标：它们的"耗时"是
            # 连接寿命而不是接口延迟，混进来会同时拉偏平均值和分位数。
            #
            # 这里只是跳过新指标，route 族与 _http_requests_total 照旧记录，
            # 所以「谁在占用连接」仍然看得到，只是不假装那是接口延迟。
            if not long_lived:
                # Read scope["route"] here rather than before the call: the router
                # only populates it once a route has matched, and scope is the same
                # object mutated in place, so the value is visible by now.
                observe_http_endpoint(
                    endpoint_label(scope, route),
                    method,
                    # 逐接口直方图每个组合占一整组 bucket 行，所以它才是承受不起
                    # 不受控状态码的那一个；上游产生的状态码进一步只留分级。
                    status_label(
                        status,
                        upstream=is_upstream_owned(
                            path, getattr(scope.get("route"), "path", None)
                        ),
                    ),
                    duration,
                )
