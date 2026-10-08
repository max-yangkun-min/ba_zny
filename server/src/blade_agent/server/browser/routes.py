"""浏览器通道的 WebSocket 端点（插件接入）与 REST 端点（blade CLI 调用）。

WebSocket 鉴权状态机：accept 后 10 秒内必须收到首条 ``auth`` 消息并通过
API key 校验，否则关闭连接；鉴权前不处理任何其他消息。
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import re
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Query,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from pydantic import BaseModel, Field

from blade_agent.server.api_key_middleware import resolve_api_key_user
from blade_agent.server.auth_setup import AuthRefreshBusy
from blade_agent.server.deps import (
    get_api_key_last_used_buffer,
    get_api_key_store,
    get_current_user_id,
    get_engine,
    get_user_db,
)
from blade_agent.server.routes.sessions_helpers import _get_owned_session

from .manager import BrowserChannelError, BrowserChannelManager, BrowserClient

logger = logging.getLogger(__name__)

router = APIRouter(tags=["browser"])

AUTH_TIMEOUT_SECONDS = 10.0
_WS_POLICY_VIOLATION = 1008

ALLOWED_ACTIONS = frozenset(
    {
        "open",
        "navigate",
        "screenshot",
        "intent",
        "read",
        "click",
        "drag",
        "evaluate",
        "select",
        "fill",
        "upload",
        "choose",
        "type",
        "key",
        "scroll",
    }
)

_HTTP_STATUS_BY_CODE = {
    "extension_offline": 503,
    "no_bound_tab": 409,
    "tab_owned_by_other": 403,
    "command_timeout": 504,
    "stopped_by_user": 409,
    "tab_closed": 409,
    "binding_changed": 409,
}


def _manager(websocket_or_request) -> BrowserChannelManager:
    return websocket_or_request.app.state.browser_manager


# ---------------------------------------------------------------------------
# WebSocket：插件接入
# ---------------------------------------------------------------------------


@router.websocket("/api/browser/ws")
async def browser_ws(websocket: WebSocket) -> None:
    await websocket.accept()
    try:
        first = await asyncio.wait_for(websocket.receive_json(), AUTH_TIMEOUT_SECONDS)
    except WebSocketDisconnect:
        return
    except (asyncio.TimeoutError, ValueError):
        await _close_websocket_safely(
            websocket, code=_WS_POLICY_VIOLATION, reason="auth required"
        )
        return

    if not isinstance(first, dict) or first.get("type") != "auth":
        await _close_websocket_safely(
            websocket, code=_WS_POLICY_VIOLATION, reason="auth required"
        )
        return
    token = first.get("token")
    if not isinstance(token, str):
        await _close_websocket_safely(
            websocket, code=_WS_POLICY_VIOLATION, reason="invalid api key"
        )
        return
    try:
        resolved = await resolve_api_key_user(
            token, store=get_api_key_store(), user_db=get_user_db()
        )
    except AuthRefreshBusy as exc:
        await _close_websocket_safely(
            websocket, code=exc.websocket_close_code, reason=str(exc.detail)
        )
        return
    if resolved is None:
        await _close_websocket_safely(
            websocket, code=_WS_POLICY_VIOLATION, reason="invalid api key"
        )
        return
    user, record = resolved
    # v3 PAT 无状态验证，没有本地 record；仅本地 key 才记录 last_used。
    if record is not None:
        get_api_key_last_used_buffer().push(record.id, datetime.now(timezone.utc))

    client_id = first.get("client_id")
    if not isinstance(client_id, str) or not client_id:
        await _close_websocket_safely(
            websocket, code=_WS_POLICY_VIOLATION, reason="client_id required"
        )
        return
    build_id = first.get("build_id")
    if not isinstance(build_id, str):
        build_id = None

    user_id = str(getattr(user, "id", ""))
    username = getattr(user, "username", None) or getattr(user, "name", None) or user_id
    manager = _manager(websocket)
    client = manager.register_client(user_id, client_id, websocket.send_json, build_id)

    try:
        await websocket.send_json({"type": "auth_ok", "user": username})
        logger.info("browser extension connected user=%s client=%s", username, client_id)
        while True:
            message = await websocket.receive_json()
            if isinstance(message, dict):
                await _dispatch(manager, client, message)
    except WebSocketDisconnect:
        pass
    except Exception:
        logger.warning("browser ws loop error client=%s", client_id, exc_info=True)
    finally:
        manager.unregister_client(client)
        logger.info("browser extension disconnected user=%s client=%s", username, client_id)


async def _close_websocket_safely(
    websocket: WebSocket, *, code: int, reason: str
) -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except WebSocketDisconnect:
        logger.debug("browser ws already disconnected while closing")
    except AttributeError as exc:
        if "transfer_data_task" not in str(exc):
            raise
        logger.debug("browser ws close ignored websockets compatibility error: %s", exc)
    except (RuntimeError, OSError) as exc:
        logger.debug("browser ws close ignored disconnected socket: %s", exc)


async def _dispatch(
    manager: BrowserChannelManager, client: BrowserClient, message: dict[str, Any]
) -> None:
    kind = message.get("type")
    if kind == "ping":
        await client.send({"type": "pong"})
    elif kind == "pong":
        pass
    elif kind == "result":
        command_id = message.get("id")
        if isinstance(command_id, str):
            manager.resolve_result(
                client,
                command_id,
                {
                    "ok": bool(message.get("ok")),
                    "data": message.get("data") or {},
                    "error": message.get("error"),
                    "code": message.get("code") if isinstance(message.get("code"), str) else "",
                },
            )
    elif kind == "register":
        bindings = message.get("bindings")
        if isinstance(bindings, list):
            allowed_bindings = [b for b in bindings if _binding_allowed(client, b)]
            await manager.restore_bindings(client, allowed_bindings)
            for item in allowed_bindings:
                await client.send(
                    {
                        "type": "bound",
                        "tab_id": item["tab_id"],
                        "session_id": item["session_id"],
                    }
                )
    elif kind == "bind":
        if _binding_allowed(client, message):
            await manager.bind(
                client,
                tab_id=message["tab_id"],
                session_id=message["session_id"],
                url=message.get("url") if isinstance(message.get("url"), str) else None,
                title=message.get("title") if isinstance(message.get("title"), str) else None,
            )
            await client.send(
                {
                    "type": "bound",
                    "tab_id": message["tab_id"],
                    "session_id": message["session_id"],
                }
            )
    elif kind == "unbind":
        tab_id = message.get("tab_id")
        if isinstance(tab_id, int):
            manager.unbind(client, tab_id=tab_id)
    elif kind == "tab_closed":
        tab_id = message.get("tab_id")
        if isinstance(tab_id, int):
            manager.tab_closed(client, tab_id=tab_id)
    else:
        logger.info("ignore unknown browser message type=%r", kind)


def _binding_allowed(client: BrowserClient, item: Any) -> bool:
    """绑定目标会话必须存在且属于该插件连接的用户，防止跨用户清掉他人绑定。"""
    if not isinstance(item, dict):
        return False
    session_id = item.get("session_id")
    tab_id = item.get("tab_id")
    if not isinstance(session_id, str) or not isinstance(tab_id, int):
        return False
    session = get_engine().get_session(session_id)
    if session is None or getattr(session, "user_id", None) != client.user_id:
        logger.warning(
            "reject browser binding: session=%s not owned by user=%s",
            session_id,
            client.user_id,
        )
        return False
    return True


# ---------------------------------------------------------------------------
# REST：blade CLI 调用
# ---------------------------------------------------------------------------


class BrowserCommand(BaseModel):
    session_id: str
    action: str
    args: dict[str, Any] = Field(default_factory=dict)


@router.post("/api/browser/command")
async def post_browser_command(
    payload: BrowserCommand,
    request: Request,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    if payload.action not in ALLOWED_ACTIONS:
        raise HTTPException(422, f"未知操作: {payload.action}")
    await asyncio.to_thread(
        lambda: _get_owned_session(get_engine(), payload.session_id, user_id)
    )
    manager: BrowserChannelManager = request.app.state.browser_manager
    try:
        return await manager.send_command(
            user_id=user_id,
            session_id=payload.session_id,
            action=payload.action,
            args=payload.args,
        )
    except BrowserChannelError as exc:
        raise HTTPException(
            status_code=_HTTP_STATUS_BY_CODE.get(exc.code, 500),
            detail={"code": exc.code, "message": exc.message},
        ) from exc


@router.get("/api/browser/status")
async def get_browser_status(
    request: Request,
    session_id: str = Query(...),
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    await asyncio.to_thread(
        _get_owned_session, get_engine(), session_id, user_id
    )
    manager: BrowserChannelManager = request.app.state.browser_manager
    return manager.status(user_id=user_id, session_id=session_id)


@router.get("/api/browser/clients")
async def get_browser_clients(
    request: Request,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """返回当前用户的插件连接状态，供桌面端安装引导使用。"""
    manager: BrowserChannelManager = request.app.state.browser_manager
    return manager.clients_status(user_id=user_id)


# ---------------------------------------------------------------------------
# 插件分发：设置页「高级」区域的下载入口
# ---------------------------------------------------------------------------

_EXTENSION_IMAGE_DIR = Path("/app/browser-extension")  # release 镜像内的固定路径
_CONFIG_JS_NAME = "config.js"
_BUILD_ID_LEN = 8


def _extension_dir() -> Path | None:
    if _EXTENSION_IMAGE_DIR.is_dir():
        return _EXTENSION_IMAGE_DIR
    # 本地开发：向上找仓库根目录
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "browser-extension"
        if candidate.is_dir() and (parent / ".git").exists():
            return candidate
    return None


def _build_extension_zip(source: Path, server_url: str, build_id: str) -> bytes:
    """打包插件目录。**调用方必须放进线程池**：遍历加 DEFLATE 都是阻塞的。"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(source.rglob("*")):
            if not path.is_file():
                continue
            relative_path = path.relative_to(source)
            archive_path = f"blade-browser-extension/{relative_path}"
            if relative_path.as_posix() == _CONFIG_JS_NAME:
                archive.writestr(archive_path, _packaged_extension_config(path, server_url, build_id))
            else:
                archive.write(path, archive_path)
    return buffer.getvalue()


@router.get("/api/browser/extension.zip")
async def download_extension(
    request: Request,
    user_id: str = Depends(get_current_user_id),
) -> Response:
    source = _extension_dir()
    if source is None:
        raise HTTPException(404, "插件目录不存在，请检查部署")
    server_url = _public_server_url(request)
    # 派生构建标识要遍历整棵插件目录，和打包一样是阻塞 IO，必须放进线程池。
    build_id = await asyncio.to_thread(_extension_build_id, source)
    # 目录很小，每次现场打包，不做缓存
    content = await asyncio.to_thread(_build_extension_zip, source, server_url, build_id)
    return Response(
        content=content,
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="blade-browser-extension.zip"'},
    )


def _public_server_url(request: Request) -> str:
    forwarded_proto = request.headers.get("x-forwarded-proto", "").split(",", 1)[0].strip()
    forwarded_host = request.headers.get("x-forwarded-host", "").split(",", 1)[0].strip()
    proto = forwarded_proto or request.url.scheme
    host = forwarded_host or request.headers.get("host") or request.url.netloc
    if proto in {"http", "https"} and host:
        return f"{proto}://{host}".rstrip("/")
    return str(request.base_url).rstrip("/")


def _packaged_extension_config(config_path: Path, server_url: str, build_id: str) -> str:
    source = config_path.read_text(encoding="utf-8")
    source = re.sub(
        r'export const DEFAULT_BA_URL = ".*?";',
        f"export const DEFAULT_BA_URL = {json.dumps(server_url)};",
        source,
        count=1,
    )
    # 注入构建标识：只用于状态展示（「更新已生效」的比对证据），不做版本准入。
    return re.sub(
        r'export const EXTENSION_BUILD_ID = ".*?";',
        f"export const EXTENSION_BUILD_ID = {json.dumps(build_id)};",
        source,
        count=1,
    )


def _extension_build_id(source: Path) -> str:
    """由插件包全部内容派生的稳定构建标识。

    对整个插件目录（排除 node_modules 等构建中间产物）做 sha256 前 8 位：任何
    代码或资源变化都会改变 id，诚实回答「浏览器加载的还是不是刚准备的那一份」。
    只对 manifest.json 取 hash 会在只改代码/资源、manifest 不变时给出相同的 id，
    客户端就会把「加载了旧扩展」误报成「更新已生效」。

    注意这个遍历会随目录规模变慢，调用方必须放进线程池（见 download_extension）。
    """
    import hashlib

    digest = hashlib.sha256()
    files: list[Path] = []
    for path in sorted(source.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(source)
        if relative.parts and relative.parts[0] == "node_modules":
            continue
        files.append(path)
    if not files:
        return ""
    for path in files:
        digest.update(path.relative_to(source).as_posix().encode("utf-8"))
        digest.update(b"\0")
        with path.open("rb") as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(block)
        digest.update(b"\0")
    return digest.hexdigest()[: _BUILD_ID_LEN]
