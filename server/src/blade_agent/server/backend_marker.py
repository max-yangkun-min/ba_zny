"""Report which implementation produced an HTTP response.

Requests reaching a deployment are answered by two implementations during the
Go migration: the Go gateway and this Python app.  ``X-Blade-Backend`` makes
that visible on the wire so a client or an operator no longer has to infer it
from the route table.  The Go gateway stamps ``go`` for its own handlers and
drops that value before proxying, which lets this middleware own the ``python``
side without the two ever colliding.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

BACKEND_HEADER = b"x-blade-backend"
BACKEND_NAME = b"python"

Scope = dict[str, Any]
Receive = Callable[[], Awaitable[dict[str, Any]]]
Send = Callable[[dict[str, Any]], Awaitable[None]]


class BackendMarker:
    """ASGI middleware adding the backend header to every HTTP response."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        async def send_marked(message: dict[str, Any]) -> None:
            if message.get("type") == "http.response.start":
                headers = list(message.get("headers") or [])
                # A response proxied from another instance already carries the
                # marker of whoever produced it; overwriting it here would name
                # the wrong backend.
                if not any(name.lower() == BACKEND_HEADER for name, _ in headers):
                    headers.append((BACKEND_HEADER, BACKEND_NAME))
                    message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_marked)
