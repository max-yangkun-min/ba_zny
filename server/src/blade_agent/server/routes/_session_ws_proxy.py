"""浏览器探测响应与手机 WebSocket 关闭的共享 helper。"""

from __future__ import annotations

from fastapi import WebSocket
from fastapi.responses import JSONResponse


class ProbeError(Exception):
    """探测失败作为正常轮询结果返回，不报告为未处理服务错误。"""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail

    def to_response(self) -> JSONResponse:
        return JSONResponse(
            status_code=self.status_code,
            content={"detail": self.detail},
            headers={"Cache-Control": "no-store"},
        )


async def safe_close_websocket(websocket: WebSocket, code: int, reason: str) -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except RuntimeError:
        pass
