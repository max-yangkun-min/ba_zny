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
from contextvars import ContextVar
from http import HTTPStatus
from typing import Any

from .http_admission import is_metrics_scrape, request_route_family
from .observability import (
    observe_http_endpoint,
    observe_http_in_flight,
    observe_http_request,
)

Scope = dict[str, Any]
Message = dict[str, Any]

_CATCH_ALL_PATHS = frozenset(
    {
        "/api/{full_path:path}",
        "/{full_path:path}",
        "/app-proxy/{label}/{path:path}",
    }
)

_UNROUTED_PREFIX = "unrouted:"

# Socket.IO's HTTP polling lives here. It is a long-lived transport: the server
# holds the request open until there is something to deliver (ping_interval is
# 60s, see app.py), so its duration is connection lifetime rather than request
# latency.
_LONG_LIVED_PATH_PREFIXES = ("/socket.io",)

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


_KNOWN_STATUSES = frozenset(int(code) for code in HTTPStatus) | {499}

# The outer ASGI middleware and route handler may run in separate tasks. A
# mutable marker is shared across copied contexts without changing response
# bodies or headers. Only a response that actually forwards an upstream status
# calls mark_upstream_status(); local errors on the same route stay exact.
_upstream_status: ContextVar[list[bool] | None] = ContextVar(
    "http_upstream_status", default=None
)


def mark_upstream_status() -> None:
    marker = _upstream_status.get()
    if marker is not None:
        marker[0] = True


_STATUS_CLASSES = frozenset({"1xx", "2xx", "3xx", "4xx", "5xx", "other"})

_PROXY_METHOD_COUNT = 7


def _status_class(status: int) -> str:
    """Collapse a status to its class, or ``other`` outside 100-599."""
    if 100 <= status <= 599:
        return f"{status // 100}xx"
    return "other"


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
        return f"{_UNROUTED_PREFIX}{route_family}"
    return path


class HTTPMetrics:
    """Records application HTTP requests, excluding metrics scrapes."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Any, send: Any) -> None:
        if scope["type"] != "http" or is_metrics_scrape(scope):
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
        upstream_status = [False]
        marker_token = _upstream_status.set(upstream_status)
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
            if not response_started:
                status = 500
            raise
        finally:
            _upstream_status.reset(marker_token)
            observe_http_in_flight(-1)
            duration = time.monotonic() - started
            bounded_status = status_label(status, upstream=upstream_status[0])
            observe_http_request(route, method, bounded_status, duration)
            if not long_lived:
                observe_http_endpoint(
                    endpoint_label(scope, route),
                    method,
                    bounded_status,
                    duration,
                )
