"""Bound the private Go-to-Python authentication bridge before verification."""

import asyncio

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

# See scripts/bench_auth_bridge.py and the issue #2435 design for the offline
# cold-login/slow-auth comparison. Match the existing OAuth transport capacity.
_AUTH_BRIDGE_CAPACITY = 20


class AuthBridgeAdmission:
    def __init__(self, app: ASGIApp, *, capacity: int = _AUTH_BRIDGE_CAPACITY) -> None:
        self.app = app
        self._capacity = capacity
        self._in_flight = 0

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or scope.get("path", "").rstrip("/") != "/api/internal/whoami"
            or scope.get("method") == "OPTIONS"
        ):
            await self.app(scope, receive, send)
            return
        # No await between checking and reserving: all requests use this app's
        # event loop. Rejected callers never queue, verify or provision users.
        if self._in_flight >= self._capacity:
            await JSONResponse(
                status_code=429,
                content={"detail": "authentication service is busy; retry later"},
                headers={"Retry-After": "1", "Cache-Control": "no-store"},
            )(scope, receive, send)
            return
        self._in_flight += 1
        messages = asyncio.Queue(maxsize=1)
        response_complete = False

        async def read_peer() -> None:
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                await messages.put(message)

        async def track_send(message) -> None:
            nonlocal response_complete
            await send(message)
            if message["type"] == "http.response.body" and not message.get(
                "more_body", False
            ):
                response_complete = True

        reader = asyncio.create_task(read_peer())
        work = asyncio.ensure_future(self.app(scope, messages.get, track_send))
        try:
            done, _ = await asyncio.wait(
                (reader, work), return_when=asyncio.FIRST_COMPLETED
            )
            if reader in done:
                reader.result()
                if not response_complete:
                    work.cancel()
                    await asyncio.gather(work, return_exceptions=True)
                    return
            await work
        finally:
            reader.cancel()
            if not work.done():
                work.cancel()
            try:
                await asyncio.gather(reader, work, return_exceptions=True)
            finally:
                self._in_flight -= 1
