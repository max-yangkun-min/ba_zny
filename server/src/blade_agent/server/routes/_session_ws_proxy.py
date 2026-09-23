"""WebSocket 双向字节转发的通用小工具，供各 session_* 代理路由共用。

原本各在 session_browser.py 里私有实现；session_app_mirror.py 需要完全相同的
转发逻辑（纯字节管道，不解析协议），抽成共享模块而不是互相 import 对方的
下划线私有函数（那样等于把内部实现细节当成模块间契约）。
"""

from __future__ import annotations

import asyncio

from fastapi import WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from websockets.exceptions import ConnectionClosed


class ProbeError(Exception):
    """探测类失败：前端靠状态码判断标签/面板要不要出现，是正常的轮询结果，
    不是未处理崩溃——沙盒未创建、镜像服务还没启动这类状态在会话生命周期里
    会稳定重复出现（比如前端每几秒探测一次），必须用 JSONResponse 直接
    返回，不能 raise HTTPException(5xx)：Sentry 的 Starlette integration
    会把后者当成 error 记下来，量大了会淹没真正的故障告警（Codex review
    指出，appmirrord 那边这条探测复用 browserd 已经踩过的同一条坑，两边
    共用这一个类，不要各写一份）。

    session_browser.py/session_app_mirror.py 共用同一个类——这类"探测型
    失败"的语义（前端怎么解读状态码、要不要进 Sentry）跟具体探测的是哪个
    子系统无关。
    """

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
