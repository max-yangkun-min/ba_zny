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
from typing import Any

from .http_admission import request_route_family
from .observability import observe_http_in_flight, observe_http_request

Scope = dict[str, Any]
Message = dict[str, Any]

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
        observe_http_in_flight(1)

        async def send_with_status(message: Message) -> None:
            nonlocal status, response_started
            if message["type"] == "http.response.start":
                status = int(message.get("status", 200))
                response_started = True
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
            observe_http_request(route, method, status, time.monotonic() - started)
