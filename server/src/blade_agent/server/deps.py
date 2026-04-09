"""Shared dependencies: Engine singleton, background session registry, auth."""

from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi import HTTPException, Request

from blade_agent.host import Engine, EngineConfig

from .auth import UserDB, verify_token
from .oauth.consumer.providers import register_providers

# -- Singletons (populated by app factory) --

_engine: Engine | None = None
_user_db: UserDB | None = None
_background_sessions: dict[str, asyncio.Task] = {}


def init_deps(workspace: Path, skills_path: Path) -> None:
    """Initialize singletons. Called once by the app factory."""
    global _engine, _user_db
    config = EngineConfig()
    _engine = Engine(skills_path=skills_path, workspace_path=workspace, config=config)
    # Share the same SQLite connection as SessionIndex to avoid lock contention
    _user_db = UserDB(workspace / ".sessions.db", conn=_engine.session_manager.index._conn)
    register_providers()


def get_engine() -> Engine:
    assert _engine is not None, "Engine not initialized"
    return _engine


def get_user_db() -> UserDB:
    assert _user_db is not None, "UserDB not initialized"
    return _user_db


def get_background_sessions() -> dict[str, asyncio.Task]:
    return _background_sessions


def get_current_user_id(request: Request) -> str:
    """Extract user_id from JWT in Authorization header."""
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        raise HTTPException(401, "Missing auth token")
    payload = verify_token(auth[7:])
    if not payload:
        raise HTTPException(401, "Invalid auth token")
    # 拒绝 OAuth provider token 访问普通业务 API
    if payload.get("type") == "provider":
        raise HTTPException(401, "Provider tokens cannot access this endpoint")
    return payload["sub"]


def get_current_user_id_with_query_token(request: Request) -> str:
    """Extract user_id from Authorization header or ``token`` query param.

    The query param fallback is needed for binary file preview where the browser
    loads resources via ``<img src>`` or ``<iframe src>`` and cannot attach
    ``Authorization`` headers.
    """
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        token = auth[7:]
    else:
        token = request.query_params.get("token", "")
    if not token:
        raise HTTPException(401, "Missing auth token")
    payload = verify_token(token)
    if not payload:
        raise HTTPException(401, "Invalid auth token")
    if payload.get("type") == "provider":
        raise HTTPException(401, "Provider tokens cannot access this endpoint")
    return payload["sub"]
