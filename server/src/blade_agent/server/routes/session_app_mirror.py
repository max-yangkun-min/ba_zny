"""沙盒通用应用镜像的后端代理（appmirrord 接入 WP3）。

把前端「电脑镜像」查看器 ↔ 沙盒内 appmirrord(:9224) 桥起来，全程复用会话鉴权。
寻址方式照抄 session_browser.py：appmirrord 的 9224 由 docker 映射到一个宿主端口，
provider 落盘到宿主侧文件（沙盒不可达），此处读取并连 <proxy_host>:<host_port>。

**只代理 GET /health 与 GET /stream 两个公开端点**——appmirrord 的 /internal/*
（launch/status）只服务同容器内的 computer CLI，不整体透传给任何调用方，
边界见 docs/specs/260721-generic-gui-app-mirror/design.md 第 3-4 节与
design-wp2-wp3.md 第 3.3 节。appmirrord 无条件注入（不像 browserd 有
sandbox_browser_mirror_enabled 总开关），本模块因此没有"功能关闭返回 404"
这一层——判定完全落在"appmirrord 端口有没有发布/就绪"。

/health 响应额外附加一个 running 字段（内部查一次 /internal/status 取出
这一个布尔值，不透传 exec/args/display 等其余内容）——供前端判断要不要展示
「电脑镜像」标签页。之所以要在后端补这一层，是因为 agent 触发 computer launch
的方式不止"直接在 bash 里敲命令"这一种：Solution 的工具函数也可能内部
subprocess 调用它，前端从 bash 命令文本里正则匹配不到这种间接调用，且这个
探测器是通用平台代码，不能为了识别某个具体 Solution 的工具函数名而写专属
分支。用运行时状态取代"猜 agent 怎么调用的"，才不依赖任何具体调用路径。

路由：

    GET  /api/sessions/{sid}/app-mirror/health
    WS   /api/sessions/{sid}/app-mirror/stream
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from typing import Literal
from urllib.parse import parse_qsl, urlencode

import httpx
import websockets
from fastapi import APIRouter, Depends, HTTPException, Request, Response, WebSocket

from blade_agent.host.sandbox._docker_appmirrord import (
    read_appmirrord_host_port,
    read_appmirrord_token,
    rotate_appmirrord_token,
)
from blade_agent.host.sessions import is_daemon_backed
from blade_agent.server.internal_http import (
    internal_async_client,
    internal_websocket,
)
from blade_agent.server.auth_setup import authenticate_request
from blade_agent.server.deps import (
    get_current_user_id,
    get_engine,
    get_session_runtime_index,
)
from blade_agent.server.routes._session_ws_proxy import (
    ProbeError,
    pump_bidirectional,
    safe_close_websocket,
)
from blade_agent.server.routes.sessions_helpers import _get_owned_session

logger = logging.getLogger(__name__)

router = APIRouter(tags=["session-app-mirror"])

_TIMEOUT = httpx.Timeout(10.0)
_SELF_HEAL_TIMEOUT_SECONDS = 15.0
_RECOVERY_HEADER = "X-Blade-Appmirrord-Recovery"
_heal_tasks: dict[str, asyncio.Task[None]] = {}

#: appmirrord 宿主端口的可达地址，约定与 _PROXY_HOST（browserd）一致，见其头注释
#: 的部署拓扑说明；bridge 部署时用该环境变量改指宿主。
_PROXY_HOST = os.environ.get("BLADE_APPMIRRORD_PROXY_HOST", "127.0.0.1")


def _is_daemon_session(session_id: str) -> bool:
    """会话是否走 daemon 运行时（无 Docker 沙盒/appmirrord）。判定逻辑复用
    session_browser.py 同名函数的理由：runtime index 未初始化（嵌入/测试场景）
    或查不到时按非 daemon 处理，不阻断。"""
    try:
        binding = get_session_runtime_index().get_including_closed(session_id)
    except Exception:
        return False
    return binding is not None and is_daemon_backed(
        getattr(binding, "runtime_type", "")
    )


def _strip_extra_params(raw_query: str) -> str:
    """appmirrord 现在按 session 维度隔离目标（多会话各自一份虚拟屏幕），
    /stream 需要知道该连哪个 session 的 websockify 实例——但这个 session 标识
    必须是本函数下面 app_mirror_stream 用已鉴权的路径参数显式拼上去的那个，
    不能相信客户端 query 里可能带的 session（客户端可以伪造，会绕过会话归属
    校验，读到别的会话的画面）。所以仍然要丢弃客户端传来的 session，只是丢的
    理由从"appmirrord 不认识这个维度"变成了"这个维度必须由服务端而不是客户端
    决定"。只透传其余查询参数（目前没有已知用途，留出扩展位）。

    同时必须丢弃 token：前端 getAuthedUrl 给这条 WS 地址拼的 ?token=<用户 bearer
    token>，只是给上面 authenticate_request 做服务端鉴权用的——那一步已经在
    调用方消费完这个 token 了。转发时如果原样带着它连去 appmirrord（在项目代码
    可执行、root 属主的不可信沙盒里），沙盒里的代码就能在每次有人打开镜像面板时
    截获一份可重放的用户凭据，直接绕过了沙盒边界要挡住的东西。"""
    kept = [(k, v) for k, v in parse_qsl(raw_query) if k not in ("session", "token")]
    return urlencode(kept)


def _appmirrord_base(
    engine, session_id: str, user_id: str
) -> tuple[str, dict[str, str]]:
    """校验会话归属，返回该会话 appmirrord 的 (基址, 鉴权头)。

    会话权限失败仍走 HTTPException（真正的 4xx）。
    探测类状态（未就绪）走 ProbeError，避免进 Sentry——见 ProbeError 头注释：
    这个端点被 RightPanel.tsx 按固定间隔轮询，"沙盒还没创建/appmirrord 还没
    起来"在会话刚开始的这段时间是完全正常、会稳定重复出现的状态，不是
    异常（Codex review 指出，同款坑 browserd 那边已经踩过、修过）。

    没有 browser_mirror_enabled 那种总开关判断——appmirrord 无条件注入，
    "功能关闭"这个状态本身不存在（需求 2.1）。
    """
    if _is_daemon_session(session_id):
        raise HTTPException(404, "通用应用镜像不适用于 daemon 运行时会话")
    _get_owned_session(engine, session_id, user_id)
    host_port = read_appmirrord_host_port(session_id, user_id)
    if host_port is None:
        raise ProbeError(503, "通用应用镜像尚未就绪（沙盒未创建或 appmirrord 未启动）")
    token = read_appmirrord_token(session_id, user_id)
    headers = {"X-Appmirrord-Token": token} if token else {}
    return f"http://{_PROXY_HOST}:{host_port}", headers


async def _passthrough(
    method: str, url: str, request: Request | None, headers: dict[str, str]
) -> Response:
    body = await request.body() if request is not None else None
    try:
        async with internal_async_client(timeout=_TIMEOUT) as client:
            resp = await client.request(method, url, content=body, headers=headers)
    except httpx.HTTPError as exc:
        return ProbeError(502, f"appmirrord 不可达: {exc}").to_response()
    media = resp.headers.get("content-type", "application/json")
    return Response(
        content=resp.content, status_code=resp.status_code, media_type=media
    )


def _is_global_token_rejection(resp: Response) -> bool:
    return resp.status_code == 403 and bytes(resp.body).strip().lower() == b"forbidden"


async def _self_heal_appmirrord(
    session_id: str, user_id: str, rejected_token: str | None
) -> Literal["healed", "recovering", "failed"]:
    """轮换被拒绝的全局 token，并通过 provider 的强制探活安全重启 daemon。"""
    existing = _heal_tasks.get(user_id)
    if existing is None:
        # 一个较慢的请求可能在前一轮自愈已经完成、单飞 task 已移除后才带着旧
        # token 返回 403。此时权威 token 已经换代，直接让调用方用新 token 重试；
        # 再轮换一次会无故重启同一用户的 daemon，并终止其中所有镜像目标。
        current_token = read_appmirrord_token(session_id, user_id)
        if current_token is not None and current_token != rejected_token:
            return "healed"

        async def _heal() -> None:
            from blade_agent.server.deps import get_sandbox_port_pool

            rotate_appmirrord_token(session_id, user_id)
            bindings = await asyncio.to_thread(
                get_sandbox_port_pool().ensure_user_block, user_id
            )
            await get_engine().warmup_user_sandbox(
                user_id,
                source="app-mirror:global-token-self-heal",
                port_bindings=bindings,
                force=True,
            )

        existing = asyncio.create_task(_heal())
        _heal_tasks[user_id] = existing

        def _forget(task: asyncio.Task[None]) -> None:
            if _heal_tasks.get(user_id) is task:
                _heal_tasks.pop(user_id, None)
            if not task.cancelled() and task.exception() is not None:
                logger.warning(
                    "appmirrord 全局 token 自愈最终失败 session=%s user=%s "
                    "reason=global_token_rejected",
                    session_id,
                    user_id,
                    exc_info=task.exception(),
                )

        existing.add_done_callback(_forget)
    try:
        await asyncio.wait_for(
            asyncio.shield(existing), timeout=_SELF_HEAL_TIMEOUT_SECONDS
        )
        return "healed"
    except TimeoutError:
        logger.warning(
            "appmirrord 全局 token 自愈仍在进行 session=%s user=%s "
            "reason=global_token_rejected",
            session_id,
            user_id,
        )
        return "recovering"
    except Exception:
        return "failed"


def _recovery_response(detail: str) -> Response:
    """明确标记后台恢复仍在进行，避免前端把普通 503 当成无限恢复。"""
    response = ProbeError(503, detail).to_response()
    response.headers[_RECOVERY_HEADER] = "in-progress"
    return response


async def _proxy_with_token_self_heal(
    session_id: str,
    user_id: str,
    method: str,
    path: str,
    request: Request | None = None,
    *,
    base: str,
    headers: dict[str, str],
) -> Response:
    resp = await _passthrough(method, f"{base}{path}", request, headers)
    if not _is_global_token_rejection(resp):
        return resp
    logger.warning(
        "appmirrord 拒绝宿主全局 token，触发一次受控自愈 "
        "session=%s user=%s reason=global_token_rejected",
        session_id,
        user_id,
    )
    outcome = await _self_heal_appmirrord(
        session_id, user_id, headers.get("X-Appmirrord-Token")
    )
    if outcome == "recovering":
        return _recovery_response("电脑镜像正在恢复，请稍后重试")
    if outcome == "failed":
        return ProbeError(503, "电脑镜像恢复失败，请稍后重试").to_response()
    try:
        base, headers = await asyncio.to_thread(
            _appmirrord_base, get_engine(), session_id, user_id
        )
    except ProbeError as exc:
        return exc.to_response()
    retry = await _passthrough(method, f"{base}{path}", request, headers)
    if _is_global_token_rejection(retry):
        # warmup 内部对增值能力采用 fail-open，任务结束不等于新进程一定采用了
        # 新 token。继续返回 403 会让前端把它当成永久错误并停止轮询。
        return ProbeError(503, "电脑镜像仍在恢复，请稍后重试").to_response()
    return retry


def _is_ws_global_token_rejection(exc: BaseException) -> bool:
    response = getattr(exc, "response", None)
    return getattr(response, "status_code", None) == 403


def _appmirrord_ws_url(base: str, session_id: str, raw_query: str) -> str:
    query = _strip_extra_params(raw_query)
    query = urlencode([("session", session_id), *parse_qsl(query)])
    return base.replace("http://", "ws://") + "/stream" + f"?{query}"


async def _appmirrord_target_running(
    base: str, headers: dict[str, str], session_id: str
) -> bool:
    """查一次 /internal/status，只取出 running 这一个布尔值——不透传
    exec/args/display 等其余字段，保持 /internal/* 仍然"不整体暴露给外部调用方"
    这条边界。查询失败（超时、appmirrord 恰好在自愈重启中）时按"没有运行"处理，
    不阻塞 /health 本身返回。

    appmirrord 现在按 session 隔离目标（同一容器内可能同时有多份虚拟屏幕），
    必须带上 session 才能查到这个会话自己的状态，否则会落到 appmirrord 那边
    "session 参数缺省"的默认桶，在多会话场景下查到别的会话或者查不到任何东西。
    """
    try:
        async with internal_async_client(timeout=_TIMEOUT) as client:
            resp = await client.get(
                f"{base}/internal/status",
                params={"session": session_id},
                headers=headers,
            )
    except httpx.HTTPError:
        return False
    if resp.status_code != 200:
        return False
    try:
        return bool(resp.json().get("data", {}).get("running", False))
    except (ValueError, AttributeError):
        return False


@router.get("/api/sessions/{session_id}/app-mirror/health")
async def app_mirror_health(
    session_id: str, user_id: str = Depends(get_current_user_id)
) -> Response:
    try:
        base, headers = await asyncio.to_thread(
            lambda: _appmirrord_base(get_engine(), session_id, user_id)
        )
    except ProbeError as exc:
        return exc.to_response()
    # 两次探测互不依赖（各自开自己的 httpx.AsyncClient），并发发出去而不是
    # 串行等两轮——这个端点被 RightPanel.tsx 按固定间隔轮询，串行等于让每次
    # 轮询都白白多付一轮网络延迟。/health 失败时下面直接把 running 探测结果
    # 丢弃、按错误响应返回，那次 /internal/status 请求算是提前预支的成本，
    # 换来的是成功路径下延迟减半，这笔账划算。
    health_resp, running = await asyncio.gather(
        _proxy_with_token_self_heal(
            session_id, user_id, "GET", "/health", base=base, headers=headers
        ),
        _appmirrord_target_running(base, headers, session_id),
    )
    if health_resp.status_code != 200:
        return health_resp
    try:
        payload = json.loads(bytes(health_resp.body))
    except (ValueError, TypeError):
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    data = payload.get("data")
    if not isinstance(data, dict):
        data = {}
    data["running"] = running
    payload["data"] = data
    return Response(
        content=json.dumps(payload).encode("utf-8"),
        status_code=200,
        media_type="application/json",
    )


@router.websocket("/api/sessions/{session_id}/app-mirror/stream")
async def app_mirror_stream(websocket: WebSocket, session_id: str) -> None:
    engine = get_engine()
    try:
        auth = await authenticate_request(websocket, allow_query_token=True)  # type: ignore[arg-type]
        base, headers = await asyncio.to_thread(
            _appmirrord_base, engine, session_id, auth.user_id
        )
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return
    except ProbeError as exc:
        await websocket.close(code=1008, reason=exc.detail)
        return
    # session 必须是这里、用路径参数里已经鉴权过的 session_id 显式拼上去的
    # 那个，不能采信 websocket.url.query 里客户端可能带的同名参数（那个已经
    # 被 _strip_extra_params 丢弃）——appmirrord 现在按 session 隔离目标，
    # 用客户端自己声明的 session 会绕过会话归属校验，读到别的会话的画面。
    raw_query = websocket.url.query or ""
    ws_url = _appmirrord_ws_url(base, session_id, raw_query)

    await websocket.accept()
    try:
        async with internal_websocket(
            ws_url, max_size=None, open_timeout=10, additional_headers=headers
        ) as upstream:
            await pump_bidirectional(websocket, upstream)
        return
    except (OSError, websockets.WebSocketException) as exc:
        if not _is_ws_global_token_rejection(exc):
            logger.warning(
                "app-mirror stream 连接 appmirrord 失败 session=%s: %s",
                session_id,
                exc,
            )
            await safe_close_websocket(websocket, 1011, "appmirrord 连接失败")
            return
        logger.warning(
            "appmirrord stream 拒绝宿主全局 token，触发一次受控自愈 "
            "session=%s user=%s reason=global_token_rejected",
            session_id,
            auth.user_id,
        )

    # 客户端连接已经 accept；用同一连接等待一次单飞自愈，并刷新端口/token 后
    # 只重试一次上游握手。自愈未完成或重试仍被拒时用 Try Again Later，保留
    # 前端已有的退避重连语义。
    outcome = await _self_heal_appmirrord(
        session_id, auth.user_id, headers.get("X-Appmirrord-Token")
    )
    if outcome != "healed":
        await safe_close_websocket(websocket, 1013, "电脑镜像正在恢复，请稍后重试")
        return
    try:
        base, headers = await asyncio.to_thread(
            _appmirrord_base, engine, session_id, auth.user_id
        )
        retry_url = _appmirrord_ws_url(base, session_id, raw_query)
        async with internal_websocket(
            retry_url, max_size=None, open_timeout=10, additional_headers=headers
        ) as upstream:
            await pump_bidirectional(websocket, upstream)
        return
    except (OSError, websockets.WebSocketException, HTTPException, ProbeError) as exc:
        retryable = _is_ws_global_token_rejection(exc)
        logger.warning(
            "app-mirror stream 自愈后仍连接失败 session=%s retryable=%s: %s",
            session_id,
            retryable,
            exc,
        )
        await safe_close_websocket(
            websocket,
            1013 if retryable else 1011,
            "电脑镜像仍在恢复，请稍后重试" if retryable else "appmirrord 连接失败",
        )
