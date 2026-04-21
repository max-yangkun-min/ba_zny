"""Shared dependencies: Engine singleton, background session registry, auth."""

from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi import HTTPException, Request

from blade_agent.host import Engine, EngineConfig
from blade_agent.host.skills.source_paths import SkillSourceConfig
from blade_agent.host.vibe_coding import VibeCodingConfigStore

from .auth import AuthenticatedUser, UserDB, resolve_authenticated_user
from .auth_cookies import TOKEN_COOKIE_NAME
from .oauth.consumer.providers import register_providers

# -- Singletons (populated by app factory) --

_engine: Engine | None = None
_user_db: UserDB | None = None
_vibe_coding_store: VibeCodingConfigStore | None = None
_background_sessions: dict[str, asyncio.Task] = {}


def init_deps(workspace: Path, skill_config: SkillSourceConfig) -> None:
    """Initialize singletons. Called once by the app factory."""
    global _engine, _user_db, _vibe_coding_store
    config = EngineConfig()
    _engine = Engine(
        skill_source_paths=skill_config.source_paths,
        workspace_path=workspace,
        config=config,
        download_cache_path=skill_config.download_cache_path,
    )
    _user_db = UserDB(workspace / ".sessions.db")
    _vibe_coding_store = VibeCodingConfigStore(workspace / ".sessions.db")
    register_providers()


def get_engine() -> Engine:
    assert _engine is not None, "Engine not initialized"
    return _engine


def get_user_db() -> UserDB:
    assert _user_db is not None, "UserDB not initialized"
    return _user_db


def get_vibe_coding_store() -> VibeCodingConfigStore:
    assert _vibe_coding_store is not None, "VibeCodingConfigStore not initialized"
    return _vibe_coding_store


def get_background_sessions() -> dict[str, asyncio.Task]:
    return _background_sessions


def _extract_token(request: Request, *, allow_query_token: bool = False) -> str | None:
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        token = auth[7:].strip()
        return token or None
    if allow_query_token:
        token = request.query_params.get("token", "").strip()
        if token:
            return token
    token = request.cookies.get(TOKEN_COOKIE_NAME, "").strip()
    return token or None


def _resolve_request_auth(
    request: Request,
    *,
    allow_query_token: bool = False,
) -> AuthenticatedUser:
    token = _extract_token(request, allow_query_token=allow_query_token)
    if token is None:
        raise HTTPException(401, "Missing auth token")
    auth_user = resolve_authenticated_user(token, get_user_db())
    if auth_user is None:
        raise HTTPException(401, "Invalid auth token")
    return auth_user


def get_current_auth(request: Request) -> AuthenticatedUser:
    return _resolve_request_auth(request)


def get_current_user_id(request: Request) -> str:
    """Extract user_id from a local JWT or Casdoor JWT."""
    return get_current_auth(request).user_id


def get_current_user_id_with_query_token(request: Request) -> str:
    """Extract user_id from Authorization header or ``token`` query param.

    The query param fallback is needed for binary file preview where the browser
    loads resources via ``<img src>`` or ``<iframe src>`` and cannot attach
    ``Authorization`` headers.
    """
    return _resolve_request_auth(request, allow_query_token=True).user_id
