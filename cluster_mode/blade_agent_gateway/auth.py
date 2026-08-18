from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass
import time
from typing import Any

from blade_auth_client import AuthConfig, BladeAuth, CasdoorClaims
from blade_agent.host.service_endpoints import service_url
from fastapi import HTTPException, Request, WebSocket, status

from .config import Settings
from .models import AuthenticatedIdentity


@dataclass(frozen=True)
class _GatewayUser:
    id: str


class _GatewayProvisioner:
    async def provision_user(self, claims: CasdoorClaims) -> _GatewayUser:
        return _GatewayUser(id=claims.sub)


@dataclass
class _CacheEntry:
    identity: AuthenticatedIdentity
    fresh_until: float
    stale_until: float


class TokenAuthenticator:
    def __init__(self, settings: Settings) -> None:
        config_path = settings.oauth_config_yaml_path
        if config_path is None:
            raise RuntimeError("OAUTH_CONFIG_YAML_PATH is required")
        auth_config = AuthConfig.from_yaml(config_path)
        if not auth_config.oauth.mock:
            auth_config.oauth.internal_endpoint = service_url("oauth")
        self._auth: BladeAuth[Any] = BladeAuth(
            auth_config,
            provisioner=_GatewayProvisioner(),
        )
        self._fresh_ttl = max(0.0, settings.auth_fresh_ttl_seconds)
        self._stale_ttl = max(self._fresh_ttl, settings.auth_stale_ttl_seconds)
        self._max_entries = max(1, settings.auth_cache_max_entries)
        self._cache: OrderedDict[str, _CacheEntry] = OrderedDict()
        self._inflight: dict[str, asyncio.Task[AuthenticatedIdentity]] = {}
        self._lock = asyncio.Lock()

    async def from_request(self, request: Request) -> AuthenticatedIdentity:
        token = _extract_bearer(request.headers.get("authorization"))
        if token is None:
            token = request.query_params.get("token")
        if token is None:
            token = request.cookies.get(getattr(self._auth.config.cookie, "name", "blade_token"))
        if not token:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Unauthorized")
        return await self.verify_cached(token)

    async def from_websocket(self, websocket: WebSocket) -> AuthenticatedIdentity:
        token = _extract_bearer(websocket.headers.get("authorization"))
        if token is None:
            token = websocket.query_params.get("token")
        if token is None:
            token = websocket.cookies.get(getattr(self._auth.config.cookie, "name", "blade_token"))
        if not token:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Unauthorized")
        return await self.verify_cached(token)

    @property
    def router(self) -> Any:
        return self._auth.router

    async def verify_cached(self, token: str) -> AuthenticatedIdentity:
        now = time.monotonic()
        async with self._lock:
            entry = self._cache.get(token)
            if entry is not None:
                self._cache.move_to_end(token)
                if entry.fresh_until > now:
                    return entry.identity
                if entry.stale_until > now:
                    self._ensure_refresh_locked(token)
                    return entry.identity
            task = self._ensure_refresh_locked(token)
        return await task

    def _ensure_refresh_locked(self, token: str) -> asyncio.Task[AuthenticatedIdentity]:
        task = self._inflight.get(token)
        if task is not None and not task.done():
            return task
        task = asyncio.create_task(self._verify(token))
        self._inflight[token] = task
        task.add_done_callback(lambda done: asyncio.create_task(self._finish_refresh(token, done)))
        return task

    async def _verify(self, token: str) -> AuthenticatedIdentity:
        claims: CasdoorClaims = await self._auth.verify(token)
        identity = AuthenticatedIdentity(
            user_id=claims.sub,
            token=token,
            claims={
                "sub": claims.sub,
                "email": claims.email,
                "name": claims.name,
                "preferred_username": claims.preferred_username,
            },
        )
        now = time.monotonic()
        async with self._lock:
            self._cache[token] = _CacheEntry(
                identity=identity,
                fresh_until=now + self._fresh_ttl,
                stale_until=now + self._stale_ttl,
            )
            self._cache.move_to_end(token)
            while len(self._cache) > self._max_entries:
                self._cache.popitem(last=False)
        return identity

    async def _finish_refresh(
        self,
        token: str,
        task: asyncio.Task[AuthenticatedIdentity],
    ) -> None:
        async with self._lock:
            if self._inflight.get(token) is task:
                self._inflight.pop(token, None)


def _extract_bearer(value: str | None) -> str | None:
    if not value:
        return None
    scheme, _, token = value.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return token.strip()
