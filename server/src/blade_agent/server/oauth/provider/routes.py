"""OAuth provider routes for blade-agent."""

from __future__ import annotations

import json
import os
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import jwt
from fastapi import APIRouter, Form, HTTPException, Request, status
from fastapi.responses import RedirectResponse

from blade_agent.server.auth import JWT_ALGORITHM, JWT_SECRET
from blade_agent.server.deps import get_current_user_id, get_user_db

router = APIRouter(prefix="/api/oauth", tags=["oauth-provider"])


@dataclass(frozen=True)
class OAuthClient:
    client_id: str
    client_secret: str
    redirect_uris: tuple[str, ...]
    name: str


def _current_request_target(request: Request) -> str:
    query = request.url.query
    return f"{request.url.path}?{query}" if query else request.url.path


def _append_query_params(url: str, **params: str | None) -> str:
    parts = urlsplit(url)
    query_items = parse_qsl(parts.query, keep_blank_values=True)
    for key, value in params.items():
        if value is not None:
            query_items.append((key, value))
    return urlunsplit(
        (
            parts.scheme,
            parts.netloc,
            parts.path,
            urlencode(query_items),
            parts.fragment,
        )
    )


def _invalid_oauth_clients_config() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail="Invalid OAUTH_CLIENTS configuration",
    )


def _load_oauth_clients() -> dict[str, OAuthClient]:
    raw = os.environ.get("OAUTH_CLIENTS", "[]")
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise _invalid_oauth_clients_config() from exc

    if not isinstance(parsed, list):
        raise _invalid_oauth_clients_config()

    clients: dict[str, OAuthClient] = {}
    for item in parsed:
        if not isinstance(item, dict):
            raise _invalid_oauth_clients_config()

        client_id = item.get("client_id")
        client_secret = item.get("client_secret")
        redirect_uris = item.get("redirect_uris")
        name = item.get("name")

        if not isinstance(client_id, str) or not client_id:
            raise _invalid_oauth_clients_config()
        if not isinstance(client_secret, str) or not client_secret:
            raise _invalid_oauth_clients_config()
        if not isinstance(name, str) or not name:
            raise _invalid_oauth_clients_config()
        if not isinstance(redirect_uris, list) or not redirect_uris:
            raise _invalid_oauth_clients_config()
        if not all(isinstance(uri, str) and uri for uri in redirect_uris):
            raise _invalid_oauth_clients_config()
        if client_id in clients:
            raise _invalid_oauth_clients_config()

        clients[client_id] = OAuthClient(
            client_id=client_id,
            client_secret=client_secret,
            redirect_uris=tuple(redirect_uris),
            name=name,
        )

    return clients


def _get_oauth_client(client_id: str) -> OAuthClient:
    client = _load_oauth_clients().get(client_id)
    if client is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid client_id",
        )
    return client


def _create_authorization_code(
    *,
    client_id: str,
    user_id: str,
    redirect_uri: str,
    scope: str | None,
) -> str:
    code = secrets.token_hex(16)
    expires_at = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
    db = get_user_db()
    db._conn.execute(
        """
        INSERT INTO oauth_authorization_codes (
            code,
            client_id,
            user_id,
            redirect_uri,
            scope,
            expires_at,
            used
        )
        VALUES (?, ?, ?, ?, ?, ?, 0)
        """,
        (code, client_id, user_id, redirect_uri, scope or "", expires_at),
    )
    db._conn.commit()
    return code


def _create_provider_token(*, user_id: str, client_id: str) -> str:
    now = datetime.now(timezone.utc)
    return jwt.encode(
        {
            "sub": user_id,
            "type": "provider",
            "aud": client_id,
            "exp": now + timedelta(hours=1),
        },
        JWT_SECRET,
        algorithm=JWT_ALGORITHM,
    )


def _decode_provider_token(token: str) -> dict:
    try:
        payload = jwt.decode(
            token,
            JWT_SECRET,
            algorithms=[JWT_ALGORITHM],
            options={
                "require": ["sub", "type", "aud", "exp"],
                "verify_aud": False,
            },
        )
    except jwt.InvalidTokenError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid access token",
        ) from exc

    if payload.get("type") != "provider":
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid access token",
        )
    return payload


def _get_bearer_token(request: Request) -> str:
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing access token",
        )
    token = auth[7:].strip()
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing access token",
        )
    return token


def _get_authorize_user_id(request: Request) -> str:
    try:
        return get_current_user_id(request)
    except HTTPException as exc:
        if exc.status_code != status.HTTP_401_UNAUTHORIZED:
            raise

    session_user_id = request.session.get("user_id")
    if isinstance(session_user_id, str) and session_user_id:
        return session_user_id

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Missing auth token",
    )


@router.get("/authorize")
def authorize(
    request: Request,
    client_id: str,
    redirect_uri: str,
    response_type: str,
    state: str | None = None,
    scope: str | None = None,
):
    if response_type != "code":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unsupported response_type",
        )

    client = _get_oauth_client(client_id)
    if redirect_uri not in client.redirect_uris:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid redirect_uri",
        )

    try:
        user_id = _get_authorize_user_id(request)
    except HTTPException as exc:
        if exc.status_code == status.HTTP_401_UNAUTHORIZED:
            login_url = _append_query_params("/login", next=_current_request_target(request))
            return RedirectResponse(login_url, status_code=status.HTTP_302_FOUND)
        raise

    if get_user_db().get_by_id(user_id) is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found")

    code = _create_authorization_code(
        client_id=client.client_id,
        user_id=user_id,
        redirect_uri=redirect_uri,
        scope=scope,
    )
    callback_url = _append_query_params(redirect_uri, code=code, state=state)
    return RedirectResponse(callback_url, status_code=status.HTTP_302_FOUND)


@router.post("/token")
def issue_token(
    grant_type: str = Form(...),
    code: str = Form(...),
    client_id: str = Form(...),
    client_secret: str = Form(...),
    redirect_uri: str = Form(...),
):
    if grant_type != "authorization_code":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unsupported grant_type",
        )

    client = _get_oauth_client(client_id)
    if client.client_secret != client_secret:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid client credentials",
        )
    if redirect_uri not in client.redirect_uris:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid redirect_uri",
        )

    db = get_user_db()
    row = db._conn.execute(
        """
        SELECT client_id, user_id, redirect_uri, expires_at, used
        FROM oauth_authorization_codes
        WHERE code = ?
        """,
        (code,),
    ).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid authorization code",
        )

    stored_client_id, user_id, stored_redirect_uri, expires_at_raw, used = row
    if stored_client_id != client.client_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid authorization code",
        )
    if stored_redirect_uri != redirect_uri:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid authorization code",
        )
    if used:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Authorization code already used",
        )

    expires_at = datetime.fromisoformat(expires_at_raw)
    if expires_at <= datetime.now(timezone.utc):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Authorization code expired",
        )

    updated = db._conn.execute(
        "UPDATE oauth_authorization_codes SET used = 1 WHERE code = ? AND used = 0",
        (code,),
    ).rowcount
    db._conn.commit()
    if updated != 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Authorization code already used",
        )

    access_token = _create_provider_token(user_id=user_id, client_id=client.client_id)
    return {
        "access_token": access_token,
        "token_type": "Bearer",
        "expires_in": 3600,
    }


@router.get("/userinfo")
def userinfo(request: Request):
    payload = _decode_provider_token(_get_bearer_token(request))
    user = get_user_db().get_by_id(payload["sub"])
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User not found",
        )

    row = get_user_db()._conn.execute(
        """
        SELECT union_id
        FROM oauth_accounts
        WHERE user_id = ? AND union_id IS NOT NULL
        ORDER BY id ASC
        LIMIT 1
        """,
        (user.id,),
    ).fetchone()

    return {
        "id": user.id,
        "username": user.username,
        "avatar_url": user.avatar_url,
        "union_id": row[0] if row else None,
    }
