"""Authenticate session capabilities without granting an account identity."""

import asyncio

from fastapi import HTTPException, Request
from blade_agent.host.sessions.anonymous import (
    AnonymousSessionStore, OWNER_PREFIX, TOKEN_PREFIX, UUID_RE, allows_http,
)
from .auth import AuthenticatedUser
from .deps_license import enforce_license
from .http_admission import require_http_user_capacity


async def authenticate_anonymous_request(
    request: Request, *, allow_query_token: bool
) -> AuthenticatedUser | None:
    from .auth_setup import extract_bearer_credential
    from .deps import get_engine

    token = extract_bearer_credential(request.headers.get("authorization"))
    if token is None and allow_query_token:
        token = request.query_params.get("token", "")
    if not token or not token.startswith(TOKEN_PREFIX):
        return None
    session_id = token[len(TOKEN_PREFIX):]
    if not UUID_RE.fullmatch(session_id) or not allows_http(request.method, request.url.path, session_id):
        raise HTTPException(403, "会话链接只允许访问对应的匿名会话")
    workspace = get_engine()._workspace

    def exists() -> bool:
        return AnonymousSessionStore(workspace / ".sessions.db").creator(session_id) is not None

    if not await asyncio.to_thread(exists):
        raise HTTPException(404, "匿名会话不存在")
    user_id = OWNER_PREFIX + session_id
    require_http_user_capacity(request, user_id)
    await enforce_license(None)
    return AuthenticatedUser(user_id=user_id, username="匿名访客", avatar_url=None, token=token, via_api_key=True)
