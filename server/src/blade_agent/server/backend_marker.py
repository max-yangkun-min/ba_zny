"""Report which implementation produced an HTTP response.

Requests reaching a deployment are answered by two implementations during the
Go migration: the Go gateway and this Python app.  ``X-Blade-Backend`` makes
that visible on the wire so a client or an operator no longer has to infer it
from the route table.  The Go gateway stamps ``go`` for its own handlers and
drops that value before proxying, which lets this middleware own the ``python``
side without the two ever colliding.
"""

from __future__ import annotations

import os
from collections.abc import Awaitable, Callable
from typing import Any

BACKEND_HEADER = b"x-blade-backend"


def worker_id() -> str:
    """当前进程的 worker 标识；单实例部署为空字符串。

    entrypoint 在单容器内起多个 uvicorn 时注入 ``BLADE_AGENT_WORKER_ID``。
    未注入时保持原来的 ``python``，所以单实例部署的行为一字不变。
    """
    return (os.environ.get("BLADE_AGENT_WORKER_ID") or "").strip()


def backend_name() -> bytes:
    """上报的后端名：``python`` 或 ``python-<worker id>``。

    多 worker 下不带标识就只能知道“是 Python 答的”，无法判断请求落在哪个
    worker；排查分流与单实例故障时这是最缺的一条信息。
    """
    worker = worker_id()
    return b"python" if not worker else f"python-{worker}".encode()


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
                    headers.append((BACKEND_HEADER, backend_name()))
                    message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_marked)
