"""沙盒浏览器镜像的后端代理（浏览器接入 WP2b）。

把前端「电脑」面板 ↔ 沙盒内 browserd(:9223) 桥起来，全程复用会话鉴权，
CDP 与 browserd 永不暴露给前端。寻址：browserd 的 9223 由 docker 映射到一个宿主端口，
provider 落盘到宿主侧文件（沙盒不可达），此处读取并连 <proxy_host>:<host_port>。

部署拓扑依赖：默认 proxy_host=127.0.0.1，要求本服务能直达宿主 loopback——
生产部署 backend 容器用 network_mode: host，成立。若部署改成 bridge 网络，
127.0.0.1 会指向 backend 自己的容器，所有会话的镜像都会「连接失败」；
此时用环境变量 BLADE_BROWSERD_PROXY_HOST 指到宿主可达地址（如网关 IP）。

请求 browserd 时带上其鉴权 token（X-Browserd-Token，provider 启动 browserd 后
读出落盘宿主侧）：browserd 对非 loopback 来源强制校验 token，阻断同 bridge
网络其他沙盒的直连（见 browserd/auth.go）。

路由：

    GET  /api/sessions/{sid}/browser/health
    GET  /api/sessions/{sid}/browser/tabs
    POST /api/sessions/{sid}/browser/tabs
    POST /api/sessions/{sid}/browser/tabs/{tab_id}/{op}   (op: activate|reload|back|forward|navigate)
    DELETE /api/sessions/{sid}/browser/tabs/{tab_id}
    POST /api/sessions/{sid}/browser/manual-control/{op}  (op: start|stop，见 docs/specs/260815-browser-takeover)
    WS   /api/sessions/{sid}/browser/stream
"""

from __future__ import annotations

import asyncio
import logging
import os
from urllib.parse import parse_qsl, quote, urlencode

import httpx
import websockets
from fastapi import APIRouter, Depends, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse

from blade_agent.host.sandbox._docker_browserd import (
    is_browserd_dormant,
    read_browserd_host_port,
    read_browserd_token,
)
from blade_agent.server.auth_setup import authenticate_request
from blade_agent.server.deps import get_current_user_id, get_engine, get_session_runtime_index
from blade_agent.server.routes.sessions_helpers import _get_owned_session

logger = logging.getLogger(__name__)

router = APIRouter(tags=["session-browser"])

_TIMEOUT = httpx.Timeout(10.0)
_ALLOWED_TAB_OPS = frozenset({"activate", "reload", "back", "forward", "navigate"})
_ALLOWED_MANUAL_CONTROL_OPS = frozenset({"start", "stop"})


class BrowserProbeError(Exception):
    """探测类失败：前端靠状态码判断标签/面板，不是未处理崩溃。

    必须用 JSONResponse 直接返回，不能 raise HTTPException(5xx)——
    Sentry 的 Starlette integration 会把后者收成 error。
    """

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail

    def to_response(self) -> JSONResponse:
        return JSONResponse(status_code=self.status_code, content={"detail": self.detail})


def _session_q(session_id: str) -> str:
    """tab 会话隔离维度：browserd 按 ?session= 过滤列表、登记归属、守卫操作
    （持久沙盒一用户一台 Chrome，多会话共用，标签页按会话分组互不相见）。"""
    return f"session={quote(session_id, safe='')}"


def _strip_session_param(raw_query: str) -> str:
    """丢弃客户端自带 query 里的 session=，只保留其余参数（画质/设备档等）。

    browserd 只认它收到的第一个 session= 值——如果原样转发客户端 query 再拼接
    服务端算出的可信 session_q，客户端塞的 session= 会排在前面被优先采信，
    等价于绕过 WS 路由自己拼 query 强制的会话隔离（同用户下拿旧会话号点开
    别的会话的镜像流）。
    """
    kept = [(k, v) for k, v in parse_qsl(raw_query) if k != "session"]
    return urlencode(kept)


def _is_daemon_session(session_id: str) -> bool:
    """会话是否走 daemon 运行时（无 Docker 沙盒/browserd）。runtime index 未初始化
    （嵌入/测试场景）或查不到时按非 daemon 处理，不阻断。"""
    try:
        binding = get_session_runtime_index().get(session_id)
    except Exception:
        return False
    return binding is not None and getattr(binding, "runtime_type", "") == "daemon"


#: browserd 宿主端口的可达地址。默认 loopback，依赖 backend 跑在 host 网络
#: （见模块 docstring 的部署拓扑说明）；bridge 部署时用该环境变量改指宿主。
_PROXY_HOST = os.environ.get("BLADE_BROWSERD_PROXY_HOST", "127.0.0.1")


def _browserd_base(engine, session_id: str, user_id: str) -> tuple[str, dict[str, str]]:
    """校验会话归属，返回该会话 browserd 的 (基址, 鉴权头)。

    会话权限失败仍走 HTTPException（真正的 4xx）。
    探测类状态（未就绪 / 已休眠）走 BrowserProbeError，避免进 Sentry。
    """
    # daemon 运行时的会话没有 Docker 沙盒/browserd，端口永远不会被创建。
    # 前端只把 200/503 当可用，404 会藏标签；daemon 会话直接 404，避免挂一个永远断的标签。
    # runtime index 未初始化（嵌入/测试场景）时拿不到就按非 daemon 继续，不阻断。
    if _is_daemon_session(session_id):
        raise HTTPException(404, "浏览器镜像不适用于 daemon 运行时会话")
    _get_owned_session(engine, session_id, user_id)
    if user_id and is_browserd_dormant(user_id):
        raise BrowserProbeError(410, "浏览器已休眠")
    # 端口/token 从宿主侧文件读取（provider 落盘，沙盒不可达，防篡改）。传 user_id 以便
    # 持久沙盒被新会话复用时 fallback 到用户键——新会话 sid 没有自己的端口文件。
    host_port = read_browserd_host_port(session_id, user_id)
    if host_port is None:
        raise BrowserProbeError(503, "浏览器镜像尚未就绪（沙盒未创建或 browserd 未启动）")
    token = read_browserd_token(session_id, user_id)
    headers = {"X-Browserd-Token": token} if token else {}
    return f"http://{_PROXY_HOST}:{host_port}", headers


async def _passthrough(
    method: str, url: str, request: Request | None, headers: dict[str, str]
) -> Response:
    body = await request.body() if request is not None else None
    try:
        async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
            resp = await client.request(method, url, content=body, headers=headers)
    except httpx.HTTPError as exc:
        return BrowserProbeError(502, f"browserd 不可达: {exc}").to_response()
    media = resp.headers.get("content-type", "application/json")
    return Response(content=resp.content, status_code=resp.status_code, media_type=media)


async def _proxy_browser(
    session_id: str,
    user_id: str,
    method: str,
    path: str,
    request: Request | None = None,
) -> Response:
    try:
        base, headers = _browserd_base(get_engine(), session_id, user_id)
    except BrowserProbeError as exc:
        return exc.to_response()
    return await _passthrough(method, f"{base}{path}", request, headers)


@router.get("/api/sessions/{session_id}/browser/health")
async def browser_health(session_id: str, user_id: str = Depends(get_current_user_id)) -> Response:
    # 不带 ensure=1：前端用这个探测「要不要显示浏览器标签」，只看 HTTP 状态码
    # （200/404/其它），不看 alive 字段——每次打开会话都会打这一枪，若带
    # ensure=1 会连带把 Chrome 唤醒，等于把"点了浏览器才启动"变成"打开会话就启动"。
    # 真正该唤醒 Chrome 的时机是面板实际打开后：/tabs 轮询、/stream 镜像流
    # 两个 browserd 端点本身就无条件 ensureChrome，天然只在用户点开面板时触发。
    return await _proxy_browser(session_id, user_id, "GET", "/health")


@router.get("/api/sessions/{session_id}/browser/tabs")
async def list_tabs(session_id: str, user_id: str = Depends(get_current_user_id)) -> Response:
    return await _proxy_browser(session_id, user_id, "GET", f"/tabs?{_session_q(session_id)}")


@router.post("/api/sessions/{session_id}/browser/tabs")
async def new_tab(
    session_id: str, request: Request, user_id: str = Depends(get_current_user_id)
) -> Response:
    return await _proxy_browser(
        session_id, user_id, "POST", f"/tabs?{_session_q(session_id)}", request
    )


@router.delete("/api/sessions/{session_id}/browser/tabs/{tab_id}")
async def close_tab(
    session_id: str, tab_id: str, user_id: str = Depends(get_current_user_id)
) -> Response:
    return await _proxy_browser(
        session_id, user_id, "DELETE", f"/tabs/{tab_id}?{_session_q(session_id)}"
    )


@router.post("/api/sessions/{session_id}/browser/tabs/{tab_id}/{op}")
async def tab_op(
    session_id: str, tab_id: str, op: str, request: Request,
    user_id: str = Depends(get_current_user_id),
) -> Response:
    if op not in _ALLOWED_TAB_OPS:
        raise HTTPException(404, "未知标签页操作")
    return await _proxy_browser(
        session_id, user_id, "POST", f"/tabs/{tab_id}/{op}?{_session_q(session_id)}", request
    )


@router.post("/api/sessions/{session_id}/browser/manual-control/{op}")
async def manual_control_op(
    session_id: str, op: str, controller: str = "", user_id: str = Depends(get_current_user_id),
) -> Response:
    """接管开始/结束的显式信号（op: start|stop），见 docs/specs/260815-browser-takeover。

    前端接管悬浮球点击、以及 agent 开始新一轮时的自动退出接管，都经这个端点
    通知 browserd 会话级的"人工驾驶"状态——不再靠 browserd 被动推断输入事件
    时间戳。请求体不需要，browserd 侧的 ManualControlStart/Stop 都不读 body。

    controller 必须原样透传给 browserd：browserd 按 controller 存接管集合而
    不是布尔值/计数（同一会话可能同时开着两个浏览器窗口都点了接管），这里如果
    漏转发，所有请求在 browserd 侧都会退化成同一个匿名 controller，等价于又
    退回布尔值语义——一个窗口退出接管会把另一个窗口也顶掉（Codex review 抓到
    的真实 bug：新加的 controller-set 实现本身没问题，是这层代理漏转发了）。
    """
    if op not in _ALLOWED_MANUAL_CONTROL_OPS:
        raise HTTPException(404, "未知接管操作")
    controller_q = f"&controller={quote(controller, safe='')}" if controller else ""
    return await _proxy_browser(
        session_id, user_id, "POST",
        f"/manual-control/{op}?{_session_q(session_id)}{controller_q}",
    )


@router.websocket("/api/sessions/{session_id}/browser/stream")
async def browser_stream(websocket: WebSocket, session_id: str) -> None:
    # WS 鉴权：query token 走与 HTTP 端点同一套解析（WebSocket 与 Request 同为 HTTPConnection）
    engine = get_engine()
    try:
        auth = await authenticate_request(websocket, allow_query_token=True)  # type: ignore[arg-type]
        base, headers = _browserd_base(engine, session_id, auth.user_id)
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return
    except BrowserProbeError as exc:
        await websocket.close(code=1008, reason=exc.detail)
        return
    query = _strip_session_param(websocket.url.query or "")
    ws_url = (
        base.replace("http://", "ws://")
        + "/stream?"
        + (query + "&" if query else "")
        + _session_q(session_id)
    )

    await websocket.accept()
    try:
        async with websockets.connect(
            ws_url, max_size=None, open_timeout=10, additional_headers=headers
        ) as upstream:
            await _pump(websocket, upstream)
    except (OSError, websockets.WebSocketException) as exc:
        logger.warning("browser stream 连接 browserd 失败 session=%s: %s", session_id, exc)
        await _safe_close(websocket, 1011, "browserd 连接失败")


async def _pump(client: WebSocket, upstream) -> None:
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
        except (WebSocketDisconnect, RuntimeError):
            return

    async def upstream_to_client() -> None:
        try:
            async for message in upstream:
                if isinstance(message, bytes):
                    await client.send_bytes(message)
                else:
                    await client.send_text(message)
        except websockets.WebSocketException:
            return

    done, pending = await asyncio.wait(
        {asyncio.create_task(client_to_upstream()), asyncio.create_task(upstream_to_client())},
        return_when=asyncio.FIRST_COMPLETED,
    )
    for task in pending:
        task.cancel()


async def _safe_close(websocket: WebSocket, code: int, reason: str) -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except RuntimeError:
        pass
