from __future__ import annotations

import logging
import os
import secrets
import uuid
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
from authlib.integrations.base_client.errors import OAuthError
from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import RedirectResponse

from blade_agent.server.auth import (
    create_token,
    ensure_casdoor_user,
)
from blade_agent.server.auth_cookies import set_auth_cookie
from blade_agent.server.deps import get_user_db
from blade_agent.server.oauth import oauth
from blade_agent.server.oauth.consumer.providers import get_registered_providers
from blade_agent.server.oauth.models import OAuthUserInfo

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/auth/oauth", tags=["oauth"])
_REDIRECT_URI_SESSION_PREFIX = "oauth_redirect_uri:"
_SESSION_USER_ID_KEY = "user_id"
_CALLBACK_ERROR = "统一登录失败，请重试"


def _password_auth_enabled() -> bool:
    return os.environ.get("DISABLE_PASSWORD_AUTH", "").strip().lower() != "true"


def _session_redirect_uri_key(provider: str, state: str) -> str:
    return f"{_REDIRECT_URI_SESSION_PREFIX}{provider}:{state}"


def _origin_from_url(value: str) -> str | None:
    parsed = urlsplit(value)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return None
    return f"{parsed.scheme}://{parsed.netloc}"


def _authorize_base_url(request: Request) -> str:
    callback_base = os.environ.get("OAUTH_CALLBACK_BASE_URL", "").rstrip("/")
    if callback_base:
        return callback_base
    return str(request.base_url).rstrip("/")


def _validate_redirect_uri(request: Request, redirect_uri: str) -> str:
    parsed = urlsplit(redirect_uri)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise HTTPException(400, "Invalid redirect_uri")

    redirect_origin = f"{parsed.scheme}://{parsed.netloc}"
    redirect_host = parsed.hostname or ""
    if redirect_host in {"localhost", "127.0.0.1"}:
        return redirect_uri

    allowed_origins: set[str] = set()
    base_origin = _origin_from_url(str(request.base_url))
    if base_origin:
        allowed_origins.add(base_origin)

    configured_origins = os.environ.get("OAUTH_ALLOWED_REDIRECT_ORIGINS", "")
    allowed_origins.update(
        origin.strip().rstrip("/")
        for origin in configured_origins.split(",")
        if origin.strip()
    )
    if redirect_origin not in allowed_origins:
        raise HTTPException(400, "Untrusted redirect_uri")
    return redirect_uri


def _append_query_params(url: str, **params: str | None) -> str:
    parts = urlsplit(url)
    keys_to_replace = {key for key, value in params.items() if value is not None}
    query_items = [
        (key, value)
        for key, value in parse_qsl(parts.query, keep_blank_values=True)
        if key not in keys_to_replace
    ]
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


def _build_redirect_url(
    redirect_uri: str,
    *,
    token: str | None = None,
    error: str | None = None,
    trace_id: str | None = None,
) -> str:
    if error is not None:
        return _append_query_params(redirect_uri, error=error, trace_id=trace_id)
    if token is not None:
        return _append_query_params(redirect_uri, token=token)
    return redirect_uri


def _require_client(provider: str):
    if provider not in get_registered_providers():
        raise HTTPException(404, f"Unknown provider: {provider}")
    client = oauth.create_client(provider)
    if client is None:
        raise HTTPException(404, f"Unknown provider: {provider}")
    return client


def _callback_url(request: Request, provider: str) -> str:
    callback_base = os.environ.get("OAUTH_CALLBACK_BASE_URL", "").rstrip("/")
    if callback_base:
        return f"{callback_base}/api/auth/oauth/{provider}/callback"
    return str(request.url_for("oauth_callback", provider=provider))


def _map_casdoor_userinfo(raw_userinfo: object) -> OAuthUserInfo:
    if isinstance(raw_userinfo, dict):
        info: dict[str, Any] = raw_userinfo
    elif hasattr(raw_userinfo, "__iter__"):
        info = dict(raw_userinfo)  # type: ignore[arg-type]
    else:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Invalid Casdoor userinfo format")

    sub = info.get("sub")
    if not isinstance(sub, str) or not sub.strip():
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Casdoor userinfo missing sub")

    preferred_username = info.get("preferred_username")
    name = info.get("name")
    email = info.get("email")
    username = (
        preferred_username
        if isinstance(preferred_username, str) and preferred_username.strip()
        else name
        if isinstance(name, str) and name.strip()
        else email
        if isinstance(email, str) and email.strip()
        else sub
    )

    picture = info.get("picture")
    avatar_url = picture.strip() if isinstance(picture, str) and picture.strip() else None

    return OAuthUserInfo(
        provider_user_id=sub,
        username=username,
        avatar_url=avatar_url,
    )


@router.get("/providers")
def list_providers(request: Request):
    return {
        "providers": get_registered_providers(),
        "password_enabled": _password_auth_enabled(),
        "authorize_base_url": _authorize_base_url(request),
    }


@router.get("/{provider}/authorize")
async def authorize(provider: str, request: Request, redirect_uri: str):
    if not redirect_uri:
        raise HTTPException(400, "Missing redirect_uri")

    client = _require_client(provider)
    validated_redirect_uri = _validate_redirect_uri(request, redirect_uri)
    state = secrets.token_urlsafe(16)
    request.session[_session_redirect_uri_key(provider, state)] = validated_redirect_uri
    return await client.authorize_redirect(
        request,
        _callback_url(request, provider),
        state=state,
    )


@router.get("/{provider}/callback", name="oauth_callback")
@router.get("/{provider}/callback/", include_in_schema=False)
async def callback(provider: str, request: Request):
    trace_id = uuid.uuid4().hex[:12]
    query_params = dict(request.query_params)
    state = query_params.get("state", "")
    casdoor_error = query_params.get("error")
    casdoor_error_description = query_params.get("error_description")
    casdoor_iss = query_params.get("iss")
    redirect_key = _session_redirect_uri_key(provider, state)
    redirect_in_session = redirect_key in request.session
    session_keys_before = sorted(request.session.keys())
    redirect_uri = request.session.pop(redirect_key, "/")

    logger.info(
        "oauth callback start trace_id=%s provider=%s state_present=%s state_len=%d "
        "code_present=%s casdoor_error=%s casdoor_error_description=%s casdoor_iss=%s "
        "redirect_in_session=%s session_keys=%s redirect_uri=%s client_host=%s "
        "user_agent=%s referer=%s",
        trace_id,
        provider,
        bool(state),
        len(state),
        bool(query_params.get("code")),
        casdoor_error,
        casdoor_error_description,
        casdoor_iss,
        redirect_in_session,
        session_keys_before,
        redirect_uri,
        request.client.host if request.client else None,
        request.headers.get("user-agent"),
        request.headers.get("referer"),
    )

    if casdoor_error:
        logger.error(
            "oauth callback casdoor returned error trace_id=%s provider=%s error=%s description=%s",
            trace_id,
            provider,
            casdoor_error,
            casdoor_error_description,
        )
        return RedirectResponse(
            _build_redirect_url(redirect_uri, error=_CALLBACK_ERROR, trace_id=trace_id),
            status_code=status.HTTP_302_FOUND,
        )

    try:
        client = _require_client(provider)
        token = await client.authorize_access_token(request)
        token_keys = sorted(token.keys()) if isinstance(token, dict) else None
        logger.info(
            "oauth callback token exchanged trace_id=%s token_keys=%s has_userinfo=%s "
            "has_id_token=%s expires_in=%s",
            trace_id,
            token_keys,
            isinstance(token, dict) and token.get("userinfo") is not None,
            isinstance(token, dict) and token.get("id_token") is not None,
            isinstance(token, dict) and token.get("expires_in"),
        )
        raw_userinfo = token.get("userinfo")
        if raw_userinfo is None:
            logger.info(
                "oauth callback fetching userinfo endpoint trace_id=%s",
                trace_id,
            )
            raw_userinfo = await client.userinfo(token=token)

        access_token = token.get("access_token")
        if not isinstance(access_token, str) or not access_token.strip():
            logger.error(
                "oauth callback missing access_token trace_id=%s token_keys=%s",
                trace_id,
                token_keys,
            )
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Casdoor token missing access_token")

        oauth_user = _map_casdoor_userinfo(raw_userinfo)
        user = ensure_casdoor_user(
            get_user_db(),
            oauth_user.provider_user_id,
            oauth_user.username,
            oauth_user.avatar_url,
        )
        request.session[_SESSION_USER_ID_KEY] = user.id
        logger.info(
            "oauth callback success trace_id=%s user_id=%s username=%s provider_user_id=%s",
            trace_id,
            user.id,
            user.username,
            oauth_user.provider_user_id,
        )
        local_token = create_token(
            user,
            auth_type="casdoor",
            provider_token=access_token.strip(),
        )
        response = RedirectResponse(
            _build_redirect_url(
                redirect_uri,
                token=local_token,
            ),
            status_code=status.HTTP_302_FOUND,
        )
        set_auth_cookie(request, response, local_token)
        return response
    except OAuthError as exc:
        logger.error(
            "oauth callback authlib OAuthError trace_id=%s provider=%s type=%s error=%s "
            "description=%s uri=%s",
            trace_id,
            provider,
            type(exc).__name__,
            getattr(exc, "error", None),
            getattr(exc, "description", None),
            getattr(exc, "uri", None),
            exc_info=True,
        )
    except httpx.HTTPError as exc:
        response = getattr(exc, "response", None)
        body_preview: str | None = None
        status_code: int | None = None
        if response is not None:
            status_code = getattr(response, "status_code", None)
            try:
                body_preview = response.text[:500]
            except Exception:  # noqa: BLE001
                body_preview = "<unreadable body>"
        logger.error(
            "oauth callback httpx error trace_id=%s provider=%s type=%s status=%s body=%s",
            trace_id,
            provider,
            type(exc).__name__,
            status_code,
            body_preview,
            exc_info=True,
        )
    except HTTPException as exc:
        logger.error(
            "oauth callback HTTPException trace_id=%s provider=%s status=%s detail=%s",
            trace_id,
            provider,
            exc.status_code,
            exc.detail,
            exc_info=True,
        )
    except Exception:
        logger.exception(
            "oauth callback unexpected failure trace_id=%s provider=%s",
            trace_id,
            provider,
        )

    return RedirectResponse(
        _build_redirect_url(redirect_uri, error=_CALLBACK_ERROR, trace_id=trace_id),
        status_code=status.HTTP_302_FOUND,
    )
