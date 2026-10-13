"""WebSocket 双向字节转发的通用工具，供 session 浏览器代理使用。"""

from __future__ import annotations

import asyncio

from fastapi import WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from websockets.exceptions import ConnectionClosed


class ProbeError(Exception):
    """探测失败作为正常轮询结果返回，不报告为未处理服务错误。"""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail

    def to_response(self) -> JSONResponse:
        # Probe results describe live runtime state. In particular, 410 responses are
        # cacheable by default and must not survive after a dormant sandbox wakes up.
        return JSONResponse(
            status_code=self.status_code,
            content={"detail": self.detail},
            headers={"Cache-Control": "no-store"},
        )


async def pump_bidirectional(client: WebSocket, upstream) -> None:
    """双向纯字节转发：任一端关闭即结束。"""

    async def client_to_upstream() -> None:
        try:
            while True:
                msg = await client.receive()
                if msg["type"] == "websocket.disconnect":
                    return
                if (data := msg.get("bytes")) is not None:
                    await upstream.send(data)
                elif (text := msg.get("text")) is not None:
                    await upstream.send(text)
        except (WebSocketDisconnect, ConnectionClosed):
            return
        except RuntimeError as exc:
            if not _is_closed_websocket_error(exc):
                raise

    async def upstream_to_client() -> None:
        try:
            async for message in upstream:
                if isinstance(message, bytes):
                    await client.send_bytes(message)
                else:
                    await client.send_text(message)
        except (WebSocketDisconnect, ConnectionClosed):
            return
        except RuntimeError as exc:
            if not _is_closed_websocket_error(exc):
                raise

    tasks = (
        asyncio.create_task(client_to_upstream()),
        asyncio.create_task(upstream_to_client()),
    )
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        # Own both tasks until they finish, including when the route is cancelled.
        for task in tasks:
            if not task.done():
                task.cancel()
        results = await asyncio.gather(*tasks, return_exceptions=True)
        errors = [result for result in results if isinstance(result, Exception)]
        if len(errors) == 1:
            raise errors[0]
        if errors:
            raise ExceptionGroup("WebSocket forwarding failed", errors)


def _is_closed_websocket_error(exc: RuntimeError) -> bool:
    # Starlette / Uvicorn report a close racing a send as RuntimeError. Do not
    # suppress other RuntimeErrors (invalid ASGI messages, application bugs).
    return str(exc) in {
        'Cannot call "receive" once a disconnect message has been received.',
        'Cannot call "send" once a close message has been sent.',
        "Unexpected ASGI message 'websocket.send', after sending 'websocket.close' "
        "or response already completed.",
    }


async def safe_close_websocket(websocket: WebSocket, code: int, reason: str) -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except RuntimeError:
        pass
