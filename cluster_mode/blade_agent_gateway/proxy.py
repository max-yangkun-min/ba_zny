from __future__ import annotations

import asyncio
from contextlib import suppress
import inspect
import logging
import time
from urllib.parse import urlparse

import httpx
from fastapi import Request, Response, WebSocket
from starlette.background import BackgroundTask
from starlette.datastructures import Headers
from starlette.responses import StreamingResponse
from starlette.websockets import WebSocketDisconnect
import websockets
from websockets.exceptions import ConnectionClosed

from .models import Upstream

logger = logging.getLogger("blade_agent_gateway")


HOP_BY_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}


class ReverseProxy:
    def __init__(
        self,
        client: httpx.AsyncClient,
        *,
        ws_open_timeout_seconds: float,
        socketio_client: httpx.AsyncClient | None = None,
        public_base_url: str | None = None,
    ) -> None:
        self._client = client
        self._socketio_client = socketio_client or client
        self._ws_open_timeout_seconds = ws_open_timeout_seconds
        self._public_origin = _parse_public_origin(public_base_url)

    async def http(self, request: Request, upstream: Upstream, path: str) -> Response:
        url = _upstream_http_url(upstream, path)
        if request.url.query:
            url = url.copy_with(query=request.url.query.encode("utf-8"))
        headers = _forward_headers(request.headers, upstream, public_origin=self._public_origin)
        if _is_socketio_polling(path):
            content = await request.body()
            resp = await self._socketio_client.request(
                request.method,
                url,
                headers=headers,
                content=content,
            )
            return Response(
                resp.content,
                status_code=resp.status_code,
                headers=_response_headers(resp.headers),
                media_type=resp.headers.get("content-type"),
            )
        req = self._client.build_request(
            request.method,
            url,
            headers=headers,
            content=request.stream(),
        )
        resp = await self._client.send(req, stream=True)
        return StreamingResponse(
            resp.aiter_raw(),
            status_code=resp.status_code,
            headers=_response_headers(resp.headers),
            background=BackgroundTask(resp.aclose),
        )

    async def websocket(
        self,
        websocket: WebSocket,
        upstream: Upstream,
        path: str,
        *,
        started_at: float | None = None,
    ) -> None:
        started_at = time.perf_counter() if started_at is None else started_at
        target = upstream.ws_base.rstrip("/") + "/" + path.lstrip("/")
        if websocket.url.query:
            target += "?" + websocket.url.query
        subprotocols = _subprotocols(websocket.headers.get("sec-websocket-protocol"))
        headers = _websocket_headers(websocket.headers, upstream)

        header_kw = _websockets_header_kw(headers)
        connect_started_at = time.perf_counter()
        async with websockets.connect(
            target,
            **header_kw,
            subprotocols=subprotocols or None,
            open_timeout=self._ws_open_timeout_seconds,
            max_size=None,
            compression=None,
        ) as upstream_ws:
            connected_at = time.perf_counter()
            logger.info(
                "ws upstream connected instance_key=%s path=/%s connect_ms=%.2f total_ms=%.2f",
                upstream.key,
                path,
                (connected_at - connect_started_at) * 1000,
                (connected_at - started_at) * 1000,
            )
            await websocket.accept(subprotocol=upstream_ws.subprotocol)
            accepted_at = time.perf_counter()
            logger.info(
                "ws client accepted instance_key=%s path=/%s accept_ms=%.2f total_ms=%.2f",
                upstream.key,
                path,
                (accepted_at - connected_at) * 1000,
                (accepted_at - started_at) * 1000,
            )
            client_to_upstream = asyncio.create_task(
                _pump_client_to_upstream(websocket, upstream_ws, upstream=upstream, path=path)
            )
            upstream_to_client = asyncio.create_task(
                _pump_upstream_to_client(websocket, upstream_ws, upstream=upstream, path=path)
            )
            done, pending = await asyncio.wait(
                {client_to_upstream, upstream_to_client},
                return_when=asyncio.FIRST_COMPLETED,
            )
            completed_at = time.perf_counter()
            logger.info(
                "ws proxy finished instance_key=%s path=/%s lifetime_ms=%.2f completed_tasks=%s pending_tasks=%s",
                upstream.key,
                path,
                (completed_at - accepted_at) * 1000,
                len(done),
                len(pending),
            )
            for task in pending:
                task.cancel()
            for task in done:
                with suppress(WebSocketDisconnect, ConnectionClosed, asyncio.CancelledError):
                    await task


def _forward_headers(
    headers: Headers,
    upstream: Upstream,
    *,
    public_origin: tuple[str, str] | None = None,
) -> dict[str, str]:
    out: dict[str, str] = {}
    public_scheme, public_host = public_origin or (
        "https" if headers.get("x-forwarded-proto") == "https" else "http",
        headers.get("host", ""),
    )
    for key, value in headers.items():
        lower = key.lower()
        if lower in HOP_BY_HOP_HEADERS or lower == "host":
            continue
        out[key] = value
    if public_host:
        out["host"] = public_host
    out["x-forwarded-host"] = public_host
    out["x-forwarded-proto"] = public_scheme
    out["x-blade-agent-instance"] = upstream.key
    return out


def _parse_public_origin(public_base_url: str | None) -> tuple[str, str] | None:
    if public_base_url is None:
        return None
    parsed = urlparse(public_base_url.strip().rstrip("/"))
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("BLADE_AGENT_GATEWAY_PUBLIC_BASE_URL must be an absolute http(s) URL")
    return parsed.scheme, parsed.netloc


def _upstream_http_url(upstream: Upstream, path: str) -> httpx.URL:
    return httpx.URL(upstream.http_base.rstrip("/") + "/" + path.lstrip("/"))


def _is_socketio_polling(path: str) -> bool:
    return path.strip("/").startswith("socket.io")


def _websocket_headers(headers: Headers, upstream: Upstream) -> list[tuple[str, str]]:
    ignored = HOP_BY_HOP_HEADERS | {
        "host",
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-protocol",
        "sec-websocket-extensions",
    }
    out: list[tuple[str, str]] = []
    for key, value in headers.items():
        if key.lower() not in ignored:
            out.append((key, value))
    out.append(("x-forwarded-host", headers.get("host", "")))
    out.append(("x-blade-agent-instance", upstream.key))
    return out


def _response_headers(headers: Headers | httpx.Headers) -> dict[str, str]:
    return {key: value for key, value in headers.items() if key.lower() not in HOP_BY_HOP_HEADERS}


def _subprotocols(value: str | None) -> list[str]:
    if not value:
        return []
    return [item.strip() for item in value.split(",") if item.strip()]


def _websockets_header_kw(headers: list[tuple[str, str]]) -> dict[str, list[tuple[str, str]]]:
    params = inspect.signature(websockets.connect).parameters
    if "additional_headers" in params:
        return {"additional_headers": headers}
    return {"extra_headers": headers}


async def _pump_client_to_upstream(
    websocket: WebSocket,
    upstream_ws,
    *,
    upstream: Upstream,
    path: str,
) -> None:
    started_at = time.perf_counter()
    first_message_logged = False
    message_count = 0
    while True:
        message = await websocket.receive()
        message_count += 1
        if not first_message_logged:
            first_message_logged = True
            logger.info(
                "ws first client message instance_key=%s path=/%s wait_ms=%.2f type=%s",
                upstream.key,
                path,
                (time.perf_counter() - started_at) * 1000,
                message.get("type"),
            )
        message_type = message.get("type")
        if message_type == "websocket.disconnect":
            logger.info(
                "ws client disconnected instance_key=%s path=/%s messages=%s",
                upstream.key,
                path,
                message_count,
            )
            await upstream_ws.close()
            return
        if "bytes" in message and message["bytes"] is not None:
            await upstream_ws.send(message["bytes"])
        elif "text" in message and message["text"] is not None:
            await upstream_ws.send(message["text"])


async def _pump_upstream_to_client(
    websocket: WebSocket,
    upstream_ws,
    *,
    upstream: Upstream,
    path: str,
) -> None:
    started_at = time.perf_counter()
    first_message_logged = False
    message_count = 0
    async for message in upstream_ws:
        message_count += 1
        if not first_message_logged:
            first_message_logged = True
            logger.info(
                "ws first upstream message instance_key=%s path=/%s wait_ms=%.2f bytes=%s",
                upstream.key,
                path,
                (time.perf_counter() - started_at) * 1000,
                len(message) if isinstance(message, bytes) else len(message.encode("utf-8")),
            )
        if isinstance(message, bytes):
            await websocket.send_bytes(message)
        else:
            await websocket.send_text(message)
    logger.info(
        "ws upstream closed instance_key=%s path=/%s messages=%s",
        upstream.key,
        path,
        message_count,
    )
