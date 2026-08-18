"""Authenticated proxy from public preview hosts to a user's sandbox ports."""

from __future__ import annotations

import asyncio
import logging
import os
from urllib.parse import parse_qsl, urlencode

import httpx
import websockets
from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Request,
    WebSocket,
    WebSocketDisconnect,
)
from starlette.background import BackgroundTask
from starlette.responses import Response, StreamingResponse

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.auth_setup import authenticate_request
from blade_agent.server.deps import (
    get_current_auth_with_query_token,
    get_engine,
    get_sandbox_port_pool,
    get_session_runtime_index,
)
from blade_agent.server.routes.sessions_helpers import _get_owned_session
from blade_agent.server.session_route_proxy import HOP_BY_HOP_HEADERS, _response_headers

logger = logging.getLogger(__name__)

router = APIRouter(tags=["session-port-proxy"])

_PROXY_HOST = os.environ.get("BLADE_SANDBOX_PORT_PROXY_HOST", "127.0.0.1")
_TIMEOUT = httpx.Timeout(connect=5.0, read=None, write=30.0, pool=5.0)
_LIMITS = httpx.Limits(max_connections=512, max_keepalive_connections=128)
_client = httpx.AsyncClient(
    timeout=_TIMEOUT,
    limits=_LIMITS,
    follow_redirects=False,
    trust_env=False,
)
_AUTH_QUERY_KEYS = frozenset({"token"})
_PROXY_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]


async def close_proxy_client() -> None:
    await _client.aclose()


def _is_daemon_session(session_id: str) -> bool:
    try:
        binding = get_session_runtime_index().get(session_id)
    except Exception:
        return False
    return binding is not None and getattr(binding, "runtime_type", "") == "daemon"


def _strip_auth_query(raw_query: str) -> str:
    if not raw_query:
        return ""
    kept = [
        (key, value)
        for key, value in parse_qsl(raw_query, keep_blank_values=True)
        if key not in _AUTH_QUERY_KEYS
    ]
    return urlencode(kept, doseq=True)


def _target_url(port: int, path: str, raw_query: str) -> str:
    target_path = "/" + path.lstrip("/")
    query = _strip_auth_query(raw_query)
    url = f"http://{_PROXY_HOST}:{port}{target_path}"
    if query:
        url = f"{url}?{query}"
    return url


def _require_owned_sandbox_port(
    session_id: str, port: int, auth: AuthenticatedUser
) -> None:
    if not 1 <= port <= 65535:
        raise HTTPException(404, "端口不存在")
    if _is_daemon_session(session_id):
        raise HTTPException(404, "该会话没有沙盒端口")
    session = _get_owned_session(get_engine(), session_id, auth.user_id)
    user_ports = {
        binding.host_port
        for binding in get_sandbox_port_pool().list_user_block(session.user_id)
    }
    if port not in user_ports:
        raise HTTPException(403, "端口不属于当前会话用户的沙盒")


def _request_headers(request: Request) -> dict[str, str]:
    headers: dict[str, str] = {}
    for key, value in request.headers.items():
        lower = key.lower()
        if lower in HOP_BY_HOP_HEADERS or lower == "host":
            continue
        headers[key] = value
    headers["x-forwarded-host"] = request.headers.get("host", "")
    headers["x-forwarded-proto"] = request.url.scheme
    return headers


def _websocket_headers(websocket: WebSocket) -> dict[str, str]:
    headers: dict[str, str] = {}
    for key, value in websocket.headers.items():
        lower = key.lower()
        if (
            lower in HOP_BY_HOP_HEADERS
            or lower == "host"
            or lower.startswith("sec-websocket")
        ):
            continue
        headers[key] = value
    headers["x-forwarded-host"] = websocket.headers.get("host", "")
    headers["x-forwarded-proto"] = websocket.url.scheme
    return headers


async def _proxy_http(
    request: Request,
    session_id: str,
    port: int,
    path: str,
    auth: AuthenticatedUser,
) -> Response:
    _require_owned_sandbox_port(session_id, port, auth)
    target = _target_url(port, path, request.url.query)
    try:
        req = _client.build_request(
            request.method,
            target,
            headers=_request_headers(request),
            content=request.stream(),
        )
        resp = await _client.send(req, stream=True)
    except httpx.HTTPError as exc:
        logger.warning(
            "sandbox port proxy failed: session=%s port=%s method=%s path=/%s error=%s",
            session_id,
            port,
            request.method,
            path,
            exc,
        )
        return Response("sandbox port unavailable", status_code=502)
    return StreamingResponse(
        resp.aiter_raw(),
        status_code=resp.status_code,
        headers=_response_headers(resp.headers),
        background=BackgroundTask(resp.aclose),
    )


@router.api_route("/proxy/{session_id}/{port}", methods=_PROXY_METHODS)
async def proxy_sandbox_port_root(
    request: Request,
    session_id: str,
    port: int,
    auth: AuthenticatedUser = Depends(get_current_auth_with_query_token),
) -> Response:
    return await _proxy_http(request, session_id, port, "", auth)


@router.api_route("/proxy/{session_id}/{port}/{path:path}", methods=_PROXY_METHODS)
async def proxy_sandbox_port_path(
    request: Request,
    session_id: str,
    port: int,
    path: str,
    auth: AuthenticatedUser = Depends(get_current_auth_with_query_token),
) -> Response:
    return await _proxy_http(request, session_id, port, path, auth)


@router.websocket("/proxy/{session_id}/{port}")
async def proxy_sandbox_port_websocket_root(
    websocket: WebSocket,
    session_id: str,
    port: int,
) -> None:
    await _proxy_websocket(websocket, session_id, port, "")


@router.websocket("/proxy/{session_id}/{port}/{path:path}")
async def proxy_sandbox_port_websocket_path(
    websocket: WebSocket,
    session_id: str,
    port: int,
    path: str,
) -> None:
    await _proxy_websocket(websocket, session_id, port, path)


async def _proxy_websocket(
    websocket: WebSocket,
    session_id: str,
    port: int,
    path: str,
) -> None:
    try:
        auth = await authenticate_request(websocket, allow_query_token=True)  # type: ignore[arg-type]
        _require_owned_sandbox_port(session_id, port, auth)
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return
    target = _target_url(port, path, websocket.url.query).replace("http://", "ws://", 1)
    await websocket.accept()
    try:
        async with websockets.connect(
            target,
            max_size=None,
            open_timeout=10,
            additional_headers=_websocket_headers(websocket),
        ) as upstream:
            await _pump_websocket(websocket, upstream)
    except (OSError, websockets.WebSocketException) as exc:
        logger.warning(
            "sandbox port websocket proxy failed: session=%s port=%s path=/%s error=%s",
            session_id,
            port,
            path,
            exc,
        )
        await _safe_close(websocket, 1011, "sandbox port unavailable")


async def _pump_websocket(client: WebSocket, upstream) -> None:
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
        {
            asyncio.create_task(client_to_upstream()),
            asyncio.create_task(upstream_to_client()),
        },
        return_when=asyncio.FIRST_COMPLETED,
    )
    for task in pending:
        task.cancel()


async def _safe_close(websocket: WebSocket, code: int, reason: str) -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except RuntimeError:
        pass
