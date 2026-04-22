"""blade-auth-client runtime assembly for the server app."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Any

from blade_auth_client import (
    AuthConfig,
    OidcClient,
    TokenVerifier,
    create_auth_router,
    authenticate_request as sdk_authenticate_request,
    make_current_user_dep,
    make_require_auth_dep,
)
from blade_auth_client.users import CasdoorClaims, LazyProvisioner
from fastapi import HTTPException, Request, status

from .auth import AuthenticatedUser, User, UserDB

logger = logging.getLogger(__name__)

_auth_runtime: "ServerAuthRuntime | None" = None


@dataclass(slots=True)
class ServerAuthRuntime:
    config: AuthConfig
    verifier: Any
    oidc_client: Any
    provisioner: LazyProvisioner[User]
    auth_router: Any
    optional_user_dep: Any
    required_user_dep: Any
    session_secret: str


class BladeAgentProvisioner(LazyProvisioner[User]):
    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    async def ensure_user(self, claims: CasdoorClaims) -> User:
        username = (
            claims.preferred_username
            or claims.name
            or claims.email
            or claims.sub
        )
        return self._user_db.ensure_casdoor_user(
            claims.sub,
            username,
            claims.picture,
        )


def init_auth(user_db: UserDB) -> None:
    global _auth_runtime
    _auth_runtime = build_auth_runtime(user_db)


def get_auth_runtime() -> ServerAuthRuntime:
    assert _auth_runtime is not None, "Auth runtime not initialized"
    return _auth_runtime


def build_auth_runtime(user_db: UserDB) -> ServerAuthRuntime:
    config = load_auth_config()
    verifier = TokenVerifier(config)
    oidc_client = OidcClient(config)
    provisioner = BladeAgentProvisioner(user_db)
    optional_user_dep = make_current_user_dep(
        config,
        verifier=verifier,
        provisioner=provisioner,
    )
    required_user_dep = make_require_auth_dep(
        config,
        verifier=verifier,
        provisioner=provisioner,
    )
    auth_router = create_auth_router(
        config,
        verifier=verifier,
        provisioner=provisioner,
        oidc_client=oidc_client,
    )
    return ServerAuthRuntime(
        config=config,
        verifier=verifier,
        oidc_client=oidc_client,
        provisioner=provisioner,
        auth_router=auth_router,
        optional_user_dep=optional_user_dep,
        required_user_dep=required_user_dep,
        session_secret=_resolve_session_secret(config),
    )


def load_auth_config() -> AuthConfig:

    return AuthConfig(
        casdoor_endpoint=_optional_env("BLADE_AUTH_CASDOOR_ENDPOINT"),
        casdoor_client_id=_required_env("BLADE_AUTH_CASDOOR_CLIENT_ID"),
        casdoor_client_secret=_required_env("BLADE_AUTH_CASDOOR_CLIENT_SECRET"),
        internal_casdoor_endpoint=_optional_env(
            "BLADE_AUTH_INTERNAL_CASDOOR_ENDPOINT",
            default="http://127.0.0.1:19000",
        ),
        public_casdoor_port=_int_env("BLADE_AUTH_PUBLIC_CASDOOR_PORT", default=19000),
        callback_base_url=_optional_env("BLADE_AUTH_CALLBACK_BASE_URL"),
        cookie_secure=_bool_env("BLADE_AUTH_COOKIE_SECURE", default=False),
        jwks_cache_ttl_seconds=_int_env("BLADE_AUTH_JWKS_CACHE_TTL_SECONDS", default=300),
    )


async def authenticate_request(
    request: Request,
    *,
    allow_query_token: bool = False,
    allow_missing: bool = False,
) -> AuthenticatedUser | None:
    runtime = get_auth_runtime()
    authenticated = await sdk_authenticate_request(
        request,
        runtime.config,
        runtime.verifier,
        runtime.provisioner,
        allow_query_token=allow_query_token,
    )
    if authenticated is None:
        if allow_missing:
            return None
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized",
        )
    user, claims, token = authenticated

    auth_user = AuthenticatedUser(
        user_id=user.id,
        username=user.username,
        avatar_url=user.avatar_url,
        token=token,
        claims={"sub": claims.sub},
    )
    return auth_user


def _resolve_session_secret(config: AuthConfig) -> str:
    explicit_secret = os.environ.get("BLADE_AUTH_SESSION_SECRET", "").strip()
    if explicit_secret:
        return explicit_secret
    logger.warning("BLADE_AUTH_SESSION_SECRET is unset; falling back to client secret")
    return config.casdoor_client_secret


def _required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise ValueError(f"Missing required auth setting: {name}")
    return value


def _optional_env(name: str, *, default: str | None = None) -> str | None:
    value = os.environ.get(name)
    if value is None or not value.strip():
        return default
    return value.strip()


def _split_csv_env(name: str) -> list[str]:
    raw = os.environ.get(name, "")
    return [item.strip().rstrip("/") for item in raw.split(",") if item.strip()]


def _bool_env(name: str, *, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _int_env(name: str, *, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return int(raw.strip())

