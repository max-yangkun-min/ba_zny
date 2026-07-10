from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
import logging
import time
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .auth import TokenAuthenticator
from .config import Settings, load_settings
from .models import Upstream
from .proxy import ReverseProxy
from .store import UserRouteStore

logger = logging.getLogger("blade_agent_gateway")

PUBLIC_AUTH_PATHS = {
    "frontend_config/settings.json",
}
PUBLIC_AUTH_PREFIXES: tuple[str, ...] = ()


class GatewayState:
    def __init__(self, settings: Settings, auth: TokenAuthenticator) -> None:
        self.settings = settings
        self.upstreams = {
            key: Upstream(key=key, http_base=base)
            for key, base in settings.upstreams.items()
        }
        self.routes = UserRouteStore(settings.db_path, list(self.upstreams))
        self.auth = auth
        timeout = httpx.Timeout(
            connect=settings.http_connect_timeout_seconds,
            read=settings.http_read_timeout_seconds,
            write=settings.http_read_timeout_seconds,
            pool=settings.http_connect_timeout_seconds,
        )
        limits = httpx.Limits(max_connections=4096, max_keepalive_connections=1024)
        self.http_client = httpx.AsyncClient(
            timeout=timeout,
            limits=limits,
            follow_redirects=False,
            trust_env=False,
        )
        socketio_timeout = httpx.Timeout(
            connect=settings.http_connect_timeout_seconds,
            read=settings.http_read_timeout_seconds,
            write=settings.http_read_timeout_seconds,
            pool=settings.http_read_timeout_seconds,
        )
        socketio_limits = httpx.Limits(max_connections=None, max_keepalive_connections=0)
        self.socketio_http_client = httpx.AsyncClient(
            timeout=socketio_timeout,
            limits=socketio_limits,
            follow_redirects=False,
            trust_env=False,
        )
        self.proxy = ReverseProxy(
            self.http_client,
            ws_open_timeout_seconds=settings.ws_open_timeout_seconds,
            socketio_client=self.socketio_http_client,
            public_base_url=settings.public_base_url,
        )

    async def close(self) -> None:
        await self.http_client.aclose()
        await self.socketio_http_client.aclose()

    def upstream_for_user(self, user_id: str) -> Upstream:
        return self.upstreams[self.routes.instance_for_user(user_id)]

    def default_upstream(self) -> Upstream:
        return next(iter(self.upstreams.values()))


def create_app() -> FastAPI:
    settings = load_settings()
    auth = TokenAuthenticator(settings)
    public_origin = _parse_public_origin(settings.public_base_url)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        state = GatewayState(settings, auth)
        app.state.gateway = state
        try:
            yield
        finally:
            await state.close()

    app = FastAPI(title="blade-agent-gateway", lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_allow_origins,
        allow_origin_regex=settings.cors_allow_origin_regex,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def force_auth_public_origin(request: Request, call_next):
        if not request.url.path.startswith("/api/auth/"):
            return await call_next(request)
        scheme, host = public_origin or _infer_request_origin(request)
        headers = [
            (key, value)
            for key, value in request.scope["headers"]
            if key.lower() != b"host"
        ]
        headers.append((b"host", host.encode("latin-1")))
        request.scope["headers"] = headers
        request.scope["scheme"] = scheme
        return await call_next(request)

    app.include_router(auth.router, prefix="/api/auth")

    @app.get(settings.health_path)
    async def health() -> JSONResponse:
        state: GatewayState = app.state.gateway
        return JSONResponse(
            {
                "ok": True,
                "upstreams": {
                    key: upstream.http_base for key, upstream in state.upstreams.items()
                },
            }
        )

    @app.get("/_admin/user-routes")
    async def list_user_routes(
        request: Request,
        limit: int = Query(default=100, ge=1, le=1000),
        offset: int = Query(default=0, ge=0),
    ) -> JSONResponse:
        state: GatewayState = request.app.state.gateway
        await state.auth.from_request(request)
        routes = state.routes.list_routes(limit=limit, offset=offset)
        return JSONResponse(
            {
                "total": state.routes.count_routes(),
                "limit": limit,
                "offset": offset,
                "routes": [
                    {
                        "user_id": route.user_id,
                        "instance_key": route.instance_key,
                        "instance_index": route.instance_index,
                        "created_at": route.created_at,
                        "updated_at": route.updated_at,
                    }
                    for route in routes
                ],
            }
        )

    @app.api_route(
        "/{path:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
    )
    async def proxy_http(path: str, request: Request):
        state: GatewayState = request.app.state.gateway
        if _is_public_auth_path(path):
            upstream = state.default_upstream()
            logger.info(
                "route public auth upstream=%s method=%s path=/%s",
                upstream.http_base,
                request.method,
                path,
            )
            try:
                return await state.proxy.http(request, upstream, path)
            except httpx.HTTPError as exc:
                logger.warning(
                    "public passthrough failed upstream=%s method=%s path=/%s error_type=%s error=%s",
                    upstream.http_base,
                    request.method,
                    path,
                    type(exc).__name__,
                    exc,
                )
                raise HTTPException(502, f"upstream request failed: {exc}") from exc

        identity = await state.auth.from_request(request)
        upstream = state.upstream_for_user(identity.user_id)
        logger.info(
            "route http user_id=%s instance_key=%s upstream=%s method=%s path=/%s",
            identity.user_id,
            upstream.key,
            upstream.http_base,
            request.method,
            path,
        )
        try:
            return await state.proxy.http(request, upstream, path)
        except httpx.HTTPError as exc:
            logger.warning(
                "user upstream failed user_id=%s instance_key=%s upstream=%s method=%s path=/%s error_type=%s error=%s",
                identity.user_id,
                upstream.key,
                upstream.http_base,
                request.method,
                path,
                type(exc).__name__,
                exc,
            )
            raise HTTPException(502, f"upstream request failed: {exc}") from exc

    @app.websocket("/{path:path}")
    async def proxy_ws(path: str, websocket: WebSocket) -> None:
        started_at = time.perf_counter()
        state: GatewayState = websocket.app.state.gateway
        try:
            auth_started_at = time.perf_counter()
            identity = await state.auth.from_websocket(websocket)
            auth_finished_at = time.perf_counter()
        except HTTPException as exc:
            logger.info(
                "ws auth failed path=/%s total_ms=%.2f status=%s detail=%s",
                path,
                (time.perf_counter() - started_at) * 1000,
                exc.status_code,
                exc.detail,
            )
            await websocket.close(code=4401, reason=str(exc.detail))
            return
        route_started_at = time.perf_counter()
        upstream = state.upstream_for_user(identity.user_id)
        route_finished_at = time.perf_counter()
        logger.info(
            "route websocket user_id=%s instance_key=%s upstream=%s path=/%s auth_ms=%.2f route_ms=%.2f total_ms=%.2f",
            identity.user_id,
            upstream.key,
            upstream.http_base,
            path,
            (auth_finished_at - auth_started_at) * 1000,
            (route_finished_at - route_started_at) * 1000,
            (route_finished_at - started_at) * 1000,
        )
        try:
            await state.proxy.websocket(websocket, upstream, path, started_at=started_at)
        except Exception:
            logger.exception(
                "ws proxy failed user_id=%s instance_key=%s path=/%s total_ms=%.2f",
                identity.user_id,
                upstream.key,
                path,
                (time.perf_counter() - started_at) * 1000,
            )
            await websocket.close(code=1011)

    return app


def _is_public_auth_path(path: str) -> bool:
    normalized = path.strip("/")
    return normalized in PUBLIC_AUTH_PATHS or any(
        normalized.startswith(prefix) for prefix in PUBLIC_AUTH_PREFIXES
    )


def _parse_public_origin(public_base_url: str | None) -> tuple[str, str] | None:
    if public_base_url is None:
        return None
    parsed = urlparse(public_base_url.strip().rstrip("/"))
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("BLADE_AGENT_GATEWAY_PUBLIC_BASE_URL must be an absolute http(s) URL")
    return parsed.scheme, parsed.netloc


def _infer_request_origin(request: Request) -> tuple[str, str]:
    scheme = request.scope.get("scheme") or "http"
    host = request.headers.get("host") or request.url.netloc
    if not host:
        server = request.scope.get("server")
        hostname = server[0] if server else "127.0.0.1"
        port = server[1] if server else None
        return scheme, _host_with_port(hostname, port, scheme)
    if _host_has_port(host):
        return scheme, host
    server = request.scope.get("server")
    port = server[1] if server else None
    return scheme, _host_with_port(host, port, scheme)


def _host_has_port(host: str) -> bool:
    if host.startswith("["):
        return "]:" in host
    return host.count(":") == 1


def _host_with_port(host: str, port: int | None, scheme: str) -> str:
    if port is None or (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return host
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"{host}:{port}"
