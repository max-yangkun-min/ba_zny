"""HTTP proxy middleware for session-owned Blade Agent services."""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from urllib.parse import urljoin

import httpx
from starlette.datastructures import Headers
from starlette.requests import ClientDisconnect, Request
from starlette.responses import Response, StreamingResponse
from starlette.background import BackgroundTask

from .session_service_routes import (
    SessionServiceRouteStore,
    current_service_url_from_env,
    extract_session_id_from_path,
)

logger = logging.getLogger(__name__)

HOP_BY_HOP_HEADERS = {
    "connection",
    "date",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "server",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}


class SessionRouteProxy:
    def __init__(self, store: SessionServiceRouteStore | None) -> None:
        self._store = store
        self._current_service_url = current_service_url_from_env()
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(connect=5.0, read=None, write=30.0, pool=5.0),
            limits=httpx.Limits(max_connections=512, max_keepalive_connections=128),
            follow_redirects=False,
            trust_env=False,
        )

    @property
    def enabled(self) -> bool:
        return self._store is not None and self._current_service_url is not None

    @property
    def current_service_url(self) -> str | None:
        return self._current_service_url

    async def close(self) -> None:
        await self._client.aclose()

    async def dispatch(
        self,
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        if not self.enabled or request.method == "OPTIONS":
            return await call_next(request)
        session_id = extract_session_id_from_path(request.url.path)
        if session_id is None or self._store is None or self._current_service_url is None:
            return await call_next(request)
        proxied = await self.proxy_if_remote(request, session_id)
        if proxied is not None:
            return proxied
        return await call_next(request)

    async def proxy_if_remote(
        self,
        request: Request,
        session_id: str,
    ) -> Response | None:
        """Proxy a request when the given Session belongs to another service."""
        if not self.enabled or self._store is None or self._current_service_url is None:
            return None
        target = self._store.target_for_session(session_id)
        if target is None or _same_service(target.service_url, self._current_service_url):
            logger.info(
                "session route first_hop=%s owner=%s action=local session=%s method=%s path=%s",
                self._current_service_url,
                target.service_url if target is not None else "-",
                session_id,
                request.method,
                request.url.path,
            )
            return None
        logger.info(
            "session route first_hop=%s owner=%s action=proxy session=%s method=%s path=%s",
            self._current_service_url,
            target.service_url,
            session_id,
            request.method,
            request.url.path,
        )
        return await self._proxy(request, target.service_url, session_id)

    async def _proxy(self, request: Request, service_url: str, session_id: str) -> Response:
        target_url = urljoin(service_url.rstrip("/") + "/", request.url.path.lstrip("/"))
        if request.url.query:
            target_url = f"{target_url}?{request.url.query}"
        headers = _forward_headers(request.headers)
        headers["x-blade-agent-routed-session"] = session_id
        headers["x-blade-agent-route-from"] = self._current_service_url or ""
        try:
            req = self._client.build_request(
                request.method,
                target_url,
                headers=headers,
                content=request.stream(),
            )
            resp = await self._client.send(req, stream=True)
        except ClientDisconnect:
            logger.debug(
                "session route proxy client disconnected: session=%s target=%s method=%s path=%s",
                session_id,
                service_url,
                request.method,
                request.url.path,
            )
            return Response("client disconnected", status_code=499)
        except httpx.HTTPError as exc:
            logger.warning(
                "session route proxy failed: session=%s target=%s method=%s path=%s error=%s",
                session_id,
                service_url,
                request.method,
                request.url.path,
                exc,
            )
            return Response("session owner service unavailable", status_code=502)
        return StreamingResponse(
            resp.aiter_raw(),
            status_code=resp.status_code,
            headers=_response_headers(resp.headers),
            background=BackgroundTask(resp.aclose),
        )


def _same_service(left: str, right: str) -> bool:
    return left.rstrip("/") == right.rstrip("/")


def _forward_headers(headers: Headers, *, skip_host: bool = True) -> dict[str, str]:
    """Copy request headers while removing hop-by-hop fields.

    Both session proxy paths use this to keep filtering behavior in sync.
    """
    out: dict[str, str] = {}
    for key, value in headers.items():
        lower = key.lower()
        if lower in HOP_BY_HOP_HEADERS or (skip_host and lower == "host"):
            continue
        out[key] = value
    return out


def _response_headers(headers: Headers | httpx.Headers) -> dict[str, str]:
    return {key: value for key, value in headers.items() if key.lower() not in HOP_BY_HOP_HEADERS}
