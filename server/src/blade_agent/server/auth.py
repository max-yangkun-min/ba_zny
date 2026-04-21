"""User authentication: local JWT + Casdoor OIDC + SQLite."""

from __future__ import annotations

from contextlib import contextmanager
import json
import logging
import os
import secrets
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal

import bcrypt
import httpx
import jwt
from jwt.algorithms import RSAAlgorithm
from pydantic import BaseModel

from .oauth.models import OAuthUserInfo

JWT_SECRET = os.environ.get("JWT_SECRET", "agent-dev-secret-change-me-32bytes")
JWT_ALGORITHM = "HS256"
JWT_EXPIRY_HOURS = 24 * 7

logger = logging.getLogger(__name__)

_CASDOOR_VERIFIER_LOCK = threading.Lock()
_casdoor_token_verifier: CasdoorTokenVerifier | None = None
_casdoor_token_verifier_signature: tuple[str, ...] | None = None


def _is_password_auth_disabled() -> bool:
    # 默认允许密码登录，保证 blade-agent 裸启动（未配 Casdoor）仍能工作。
    # 生产部署的"默认关闭密码登录"由配置层（box-configs config.yaml.example 的
    # disable_password_auth: true）显式下发 DISABLE_PASSWORD_AUTH=true 来实现。
    return os.environ.get("DISABLE_PASSWORD_AUTH", "").strip().lower() == "true"


def _casdoor_login_config() -> dict[str, str]:
    return {
        "CASDOOR_ISSUER_URL": os.environ.get("CASDOOR_ISSUER_URL", "").strip(),
        "CASDOOR_CLIENT_ID": os.environ.get("CASDOOR_CLIENT_ID", "").strip(),
        "CASDOOR_CLIENT_SECRET": os.environ.get("CASDOOR_CLIENT_SECRET", "").strip(),
    }


def _casdoor_verifier_config() -> dict[str, str]:
    return {
        "CASDOOR_ISSUER_URL": os.environ.get("CASDOOR_ISSUER_URL", "").strip(),
        "CASDOOR_CLIENT_ID": os.environ.get("CASDOOR_CLIENT_ID", "").strip(),
    }


def _casdoor_cache_ttl_seconds() -> int:
    raw = os.environ.get("CASDOOR_JWKS_CACHE_TTL_SECONDS", "300").strip() or "300"
    try:
        ttl = int(raw)
    except ValueError as exc:
        raise ValueError("CASDOOR_JWKS_CACHE_TTL_SECONDS must be an integer") from exc
    if ttl <= 0:
        raise ValueError("CASDOOR_JWKS_CACHE_TTL_SECONDS must be positive")
    return ttl


def casdoor_login_enabled() -> bool:
    return all(_casdoor_login_config().values())


def casdoor_token_verification_enabled() -> bool:
    return all(_casdoor_verifier_config().values())


def validate_casdoor_configuration() -> None:
    config = _casdoor_login_config()
    provided_keys = [key for key, value in config.items() if value]
    missing_keys = [key for key, value in config.items() if not value]

    if provided_keys and missing_keys:
        missing = ", ".join(missing_keys)
        raise ValueError(f"Incomplete Casdoor configuration: missing {missing}")

    _casdoor_cache_ttl_seconds()

    if _is_password_auth_disabled() and missing_keys:
        missing = ", ".join(missing_keys)
        raise ValueError(
            "Casdoor configuration is required when DISABLE_PASSWORD_AUTH=true: "
            f"missing {missing}"
        )


class User(BaseModel):
    id: str
    username: str
    avatar_url: str | None = None
    created_at: datetime


class UserDB:
    """SQLite-backed user store. Uses the same DB as sessions."""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._external_conn = conn
        self._conn_lock = threading.Lock()
        with self._connection() as active_conn:
            self._ensure_schema(active_conn)

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self._db_path), timeout=10, check_same_thread=False)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    @contextmanager
    def _connection(self):
        if self._external_conn is not None:
            with self._conn_lock:
                yield self._external_conn
            return
        conn = self._connect()
        try:
            yield conn
        finally:
            conn.close()

    def _ensure_schema(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        try:
            conn.execute("ALTER TABLE users ADD COLUMN avatar_url TEXT")
        except sqlite3.OperationalError as e:
            if "duplicate column name" not in str(e).lower():
                raise
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS oauth_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                provider TEXT NOT NULL,
                provider_user_id TEXT NOT NULL,
                union_id TEXT,
                provider_username TEXT,
                avatar_url TEXT,
                created_at TEXT NOT NULL,
                UNIQUE(provider, provider_user_id)
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user_id ON oauth_accounts(user_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_oauth_accounts_union_id ON oauth_accounts(union_id)"
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
                code TEXT PRIMARY KEY,
                client_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                redirect_uri TEXT NOT NULL,
                scope TEXT DEFAULT '',
                expires_at TEXT NOT NULL,
                used INTEGER DEFAULT 0
            )
            """
        )
        conn.commit()

    def create(self, username: str, password: str) -> User:
        with self._connection() as conn:
            return self._create_with_conn(conn, username, password)

    def _create_with_conn(self, conn: sqlite3.Connection, username: str, password: str) -> User:
        user_id = uuid.uuid4().hex[:12]
        now = datetime.now(timezone.utc).isoformat()
        pw_hash = bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()
        try:
            conn.execute(
                "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)",
                (user_id, username, pw_hash, now),
            )
            conn.commit()
        except sqlite3.IntegrityError as exc:
            raise ValueError(f"Username '{username}' already exists") from exc
        return User(
            id=user_id,
            username=username,
            avatar_url=None,
            created_at=datetime.fromisoformat(now),
        )

    def verify(self, username: str, password: str) -> User | None:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT id, username, password_hash, avatar_url, created_at FROM users WHERE username = ?",
                (username,),
            ).fetchone()
        if not row:
            return None
        uid, uname, pw_hash, avatar_url, created = row
        if not pw_hash:
            return None
        if not bcrypt.checkpw(password.encode(), pw_hash.encode()):
            return None
        return User(
            id=uid,
            username=uname,
            avatar_url=avatar_url,
            created_at=datetime.fromisoformat(created),
        )

    def get_by_id(self, user_id: str) -> User | None:
        with self._connection() as conn:
            return self._get_by_id_with_conn(conn, user_id)

    def _get_by_id_with_conn(self, conn: sqlite3.Connection, user_id: str) -> User | None:
        row = conn.execute(
            "SELECT id, username, avatar_url, created_at FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
        if not row:
            return None
        return User(
            id=row[0],
            username=row[1],
            avatar_url=row[2],
            created_at=datetime.fromisoformat(row[3]),
        )

    def create_oauth_user(
        self,
        username: str,
        avatar_url: str | None = None,
        *,
        user_id: str | None = None,
    ) -> User:
        with self._connection() as conn:
            return self._create_oauth_user_with_conn(
                conn,
                username,
                avatar_url,
                user_id=user_id,
            )

    def _create_oauth_user_with_conn(
        self,
        conn: sqlite3.Connection,
        username: str,
        avatar_url: str | None = None,
        *,
        user_id: str | None = None,
    ) -> User:
        resolved_user_id = user_id or uuid.uuid4().hex[:12]
        now = datetime.now(timezone.utc).isoformat()
        try:
            conn.execute(
                """
                INSERT INTO users (id, username, password_hash, avatar_url, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (resolved_user_id, username, "", avatar_url, now),
            )
            conn.commit()
        except sqlite3.IntegrityError as exc:
            raise ValueError(f"Username '{username}' already exists") from exc
        return User(
            id=resolved_user_id,
            username=username,
            avatar_url=avatar_url,
            created_at=datetime.fromisoformat(now),
        )

    def find_or_create_oauth_user(self, provider: str, info: OAuthUserInfo) -> User:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT user_id
                FROM oauth_accounts
                WHERE provider = ? AND provider_user_id = ?
                """,
                (provider, info.provider_user_id),
            ).fetchone()
            if row:
                existing_user_id = str(row[0])
                user = self._get_by_id_with_conn(conn, existing_user_id)
                if user is None:
                    user = self._create_oauth_user_with_conn(
                        conn,
                        self._ensure_unique_username_with_conn(conn, info.username),
                        info.avatar_url,
                        user_id=existing_user_id,
                    )
                self._link_oauth_with_conn(conn, existing_user_id, provider, info)
                synced = self._sync_user_profile_with_conn(
                    conn,
                    existing_user_id,
                    username=info.username,
                    avatar_url=info.avatar_url,
                )
                return synced or user

            preferred_user_id: str | None = None
            if provider == "casdoor" and self._get_by_id_with_conn(conn, info.provider_user_id) is None:
                preferred_user_id = info.provider_user_id

            user = self._create_oauth_user_with_conn(
                conn,
                self._ensure_unique_username_with_conn(conn, info.username),
                info.avatar_url,
                user_id=preferred_user_id,
            )
            self._link_oauth_with_conn(conn, user.id, provider, info)
            synced = self._sync_user_profile_with_conn(
                conn,
                user.id,
                username=info.username,
                avatar_url=info.avatar_url,
            )
            return synced or user

    def ensure_casdoor_user(
        self,
        casdoor_sub: str,
        username: str,
        avatar_url: str | None = None,
    ) -> User:
        return self.find_or_create_oauth_user(
            "casdoor",
            OAuthUserInfo(
                provider_user_id=casdoor_sub,
                username=username,
                avatar_url=avatar_url,
            ),
        )

    def link_oauth(self, user_id: str, provider: str, info: OAuthUserInfo) -> None:
        with self._connection() as conn:
            self._link_oauth_with_conn(conn, user_id, provider, info)

    def _link_oauth_with_conn(
        self,
        conn: sqlite3.Connection,
        user_id: str,
        provider: str,
        info: OAuthUserInfo,
    ) -> None:
        existing = conn.execute(
            """
            SELECT user_id
            FROM oauth_accounts
            WHERE provider = ? AND provider_user_id = ?
            """,
            (provider, info.provider_user_id),
        ).fetchone()
        if existing:
            conn.execute(
                """
                UPDATE oauth_accounts
                SET user_id = ?,
                    union_id = ?,
                    provider_username = ?,
                    avatar_url = ?
                WHERE provider = ? AND provider_user_id = ?
                """,
                (
                    user_id,
                    info.union_id,
                    info.username,
                    info.avatar_url,
                    provider,
                    info.provider_user_id,
                ),
            )
            conn.commit()
            return

        now = datetime.now(timezone.utc).isoformat()
        conn.execute(
            """
            INSERT INTO oauth_accounts (
                user_id,
                provider,
                provider_user_id,
                union_id,
                provider_username,
                avatar_url,
                created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                user_id,
                provider,
                info.provider_user_id,
                info.union_id,
                info.username,
                info.avatar_url,
                now,
            ),
        )
        conn.commit()

    def update_avatar(self, user_id: str, avatar_url: str | None) -> None:
        with self._connection() as conn:
            conn.execute(
                "UPDATE users SET avatar_url = ? WHERE id = ?",
                (avatar_url, user_id),
            )
            conn.commit()

    def ensure_unique_username(
        self,
        base_name: str,
        *,
        exclude_user_id: str | None = None,
    ) -> str:
        with self._connection() as conn:
            return self._ensure_unique_username_with_conn(
                conn,
                base_name,
                exclude_user_id=exclude_user_id,
            )

    def _ensure_unique_username_with_conn(
        self,
        conn: sqlite3.Connection,
        base_name: str,
        *,
        exclude_user_id: str | None = None,
    ) -> str:
        base = base_name.strip() or "user"
        candidate = base
        if not self._username_exists_with_conn(conn, candidate, exclude_user_id=exclude_user_id):
            return candidate

        while True:
            candidate = f"{base}_{secrets.token_hex(2)}"
            if not self._username_exists_with_conn(conn, candidate, exclude_user_id=exclude_user_id):
                return candidate

    def sync_user_profile(
        self,
        user_id: str,
        *,
        username: str | None = None,
        avatar_url: str | None = None,
    ) -> User | None:
        with self._connection() as conn:
            return self._sync_user_profile_with_conn(
                conn,
                user_id,
                username=username,
                avatar_url=avatar_url,
            )

    def _sync_user_profile_with_conn(
        self,
        conn: sqlite3.Connection,
        user_id: str,
        *,
        username: str | None = None,
        avatar_url: str | None = None,
    ) -> User | None:
        current = self._get_by_id_with_conn(conn, user_id)
        if current is None:
            return None

        next_username = current.username
        if username is not None and username.strip():
            desired = username.strip()
            already_using_desired_base = current.username == desired or current.username.startswith(
                f"{desired}_"
            )
            if not already_using_desired_base:
                next_username = self._ensure_unique_username_with_conn(
                    conn,
                    desired,
                    exclude_user_id=user_id,
                )

        next_avatar = avatar_url if avatar_url is not None else current.avatar_url

        if next_username == current.username and next_avatar == current.avatar_url:
            return current

        conn.execute(
            "UPDATE users SET username = ?, avatar_url = ? WHERE id = ?",
            (next_username, next_avatar, user_id),
        )
        conn.commit()
        return self._get_by_id_with_conn(conn, user_id)

    def _username_exists(
        self,
        username: str,
        *,
        exclude_user_id: str | None = None,
    ) -> bool:
        with self._connection() as conn:
            return self._username_exists_with_conn(
                conn,
                username,
                exclude_user_id=exclude_user_id,
            )

    def _username_exists_with_conn(
        self,
        conn: sqlite3.Connection,
        username: str,
        *,
        exclude_user_id: str | None = None,
    ) -> bool:
        if exclude_user_id is None:
            row = conn.execute(
                "SELECT 1 FROM users WHERE username = ?",
                (username,),
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT 1 FROM users WHERE username = ? AND id != ?",
                (username, exclude_user_id),
            ).fetchone()
        return row is not None


def create_token(
    user: User,
    *,
    auth_type: Literal["local", "casdoor"] = "local",
    provider_token: str | None = None,
) -> str:
    # 跨 app SSO 约定（见 box-configs docs/specs/260420-cross-app-sso）：
    # blade_token cookie 由三方共享，payload 至少包含 {sub, username, exp}。
    # type="login" 表示这是一个 session token（对应其他应用的 create_token），
    # 避免 upstream 的 verify 端 type 白名单把跨 app 场景卡住。
    # provider / provider_token 是 blade-agent 内部识别 casdoor 登录的私有字段，
    # 其他应用 verify 时忽略即可，不在协议层面做约束。
    now = datetime.now(timezone.utc)
    payload: dict[str, Any] = {
        "sub": user.id,
        "username": user.username,
        "type": "login",
        "exp": now + timedelta(hours=JWT_EXPIRY_HOURS),
    }
    if auth_type == "casdoor":
        payload["provider"] = "casdoor"
        payload["provider_token"] = provider_token or ""
    return jwt.encode(
        payload,
        JWT_SECRET,
        algorithm=JWT_ALGORITHM,
    )


def verify_token(token: str) -> dict[str, Any] | None:
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
    except jwt.InvalidTokenError:
        return None
    return payload if isinstance(payload, dict) else None


@dataclass(frozen=True)
class AuthenticatedUser:
    user_id: str
    username: str
    avatar_url: str | None
    auth_type: Literal["local", "casdoor"]
    token: str
    claims: dict[str, Any]


class CasdoorTokenVerifier:
    """Verifies Casdoor JWTs via OIDC discovery and cached JWKS."""

    def __init__(
        self,
        *,
        issuer_url: str,
        audience: str,
        cache_ttl_seconds: int = 300,
        timeout_seconds: float = 5.0,
    ) -> None:
        self._issuer_url = issuer_url.rstrip("/")
        self._audience = audience
        self._cache_ttl_seconds = cache_ttl_seconds
        self._timeout_seconds = timeout_seconds
        self._lock = threading.Lock()
        self._discovery: dict[str, Any] | None = None
        self._discovery_expires_at = 0.0
        self._jwks: dict[str, Any] | None = None
        self._jwks_expires_at = 0.0

    def verify(self, token: str) -> dict[str, Any] | None:
        try:
            return self._verify(token)
        except (jwt.PyJWTError, httpx.HTTPError, ValueError):
            return None

    def _verify(self, token: str) -> dict[str, Any] | None:
        header = jwt.get_unverified_header(token)
        if header.get("alg") != "RS256":
            return None

        kid = header.get("kid")
        if not isinstance(kid, str) or not kid:
            return None

        key = self._get_signing_key(kid)
        if key is None:
            key = self._get_signing_key(kid, force_refresh=True)
        if key is None:
            return None

        payload = jwt.decode(
            token,
            key,  # type: ignore[arg-type]  # RSAAlgorithm.from_jwk returns AllowedRSAKeys
            algorithms=["RS256"],
            issuer=self._get_discovery()["issuer"],
            audience=self._audience,
            options={"require": ["exp", "nbf", "iss", "sub", "aud"]},
        )
        return payload if isinstance(payload, dict) else None

    def _get_signing_key(self, kid: str, *, force_refresh: bool = False):
        jwks = self._get_jwks(force_refresh=force_refresh)
        for jwk in jwks.get("keys", []):
            if not isinstance(jwk, dict):
                continue
            if jwk.get("kid") != kid:
                continue
            return RSAAlgorithm.from_jwk(json.dumps(jwk))
        return None

    def _get_discovery(self, *, force_refresh: bool = False) -> dict[str, Any]:
        now = time.monotonic()
        with self._lock:
            if (
                not force_refresh
                and self._discovery is not None
                and now < self._discovery_expires_at
            ):
                return self._discovery

            discovery = self._fetch_json(
                f"{self._issuer_url}/.well-known/openid-configuration"
            )
            issuer = discovery.get("issuer")
            jwks_uri = discovery.get("jwks_uri")
            if not isinstance(issuer, str) or not issuer:
                raise ValueError("Casdoor discovery response missing issuer")
            if not isinstance(jwks_uri, str) or not jwks_uri:
                raise ValueError("Casdoor discovery response missing jwks_uri")

            self._discovery = discovery
            self._discovery_expires_at = time.monotonic() + self._cache_ttl_seconds
            return discovery

    def _get_jwks(self, *, force_refresh: bool = False) -> dict[str, Any]:
        now = time.monotonic()
        with self._lock:
            if not force_refresh and self._jwks is not None and now < self._jwks_expires_at:
                return self._jwks

            discovery = self._discovery
            if (
                discovery is None
                or force_refresh
                or now >= self._discovery_expires_at
            ):
                discovery = self._fetch_json(
                    f"{self._issuer_url}/.well-known/openid-configuration"
                )
                issuer = discovery.get("issuer")
                jwks_uri = discovery.get("jwks_uri")
                if not isinstance(issuer, str) or not issuer:
                    raise ValueError("Casdoor discovery response missing issuer")
                if not isinstance(jwks_uri, str) or not jwks_uri:
                    raise ValueError("Casdoor discovery response missing jwks_uri")
                self._discovery = discovery
                self._discovery_expires_at = time.monotonic() + self._cache_ttl_seconds

            jwks_uri = str(discovery["jwks_uri"])
            jwks = self._fetch_json(jwks_uri)
            keys = jwks.get("keys")
            if not isinstance(keys, list):
                raise ValueError("Casdoor JWKS response missing keys")

            self._jwks = jwks
            self._jwks_expires_at = time.monotonic() + self._cache_ttl_seconds
            return jwks

    def _fetch_json(self, url: str) -> dict[str, Any]:
        with httpx.Client(timeout=self._timeout_seconds, follow_redirects=True) as client:
            response = client.get(url)
            response.raise_for_status()
            data = response.json()
        if not isinstance(data, dict):
            raise ValueError(f"Expected JSON object from {url}")
        return data


def get_casdoor_token_verifier() -> CasdoorTokenVerifier | None:
    global _casdoor_token_verifier
    global _casdoor_token_verifier_signature

    if not casdoor_token_verification_enabled():
        return None

    signature = (
        os.environ.get("CASDOOR_ISSUER_URL", "").strip(),
        os.environ.get("CASDOOR_CLIENT_ID", "").strip(),
        str(_casdoor_cache_ttl_seconds()),
    )

    with _CASDOOR_VERIFIER_LOCK:
        if _casdoor_token_verifier is None or _casdoor_token_verifier_signature != signature:
            _casdoor_token_verifier = CasdoorTokenVerifier(
                issuer_url=signature[0],
                audience=signature[1],
                cache_ttl_seconds=int(signature[2]),
            )
            _casdoor_token_verifier_signature = signature
        return _casdoor_token_verifier


def _claims_username(claims: dict[str, Any]) -> str:
    for key in ("preferred_username", "name", "email", "sub"):
        value = claims.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return "user"


def _claims_avatar_url(claims: dict[str, Any]) -> str | None:
    for key in ("picture", "avatar_url"):
        value = claims.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def ensure_casdoor_user(
    user_db: UserDB,
    casdoor_sub: str,
    username: str,
    avatar_url: str | None = None,
) -> User:
    return user_db.ensure_casdoor_user(casdoor_sub, username, avatar_url)


def ensure_local_user_by_id(
    user_db: UserDB,
    user_id: str,
    username: str,
    avatar_url: str | None = None,
) -> User | None:
    user = user_db.get_by_id(user_id)
    if user is not None:
        return user

    try:
        return user_db.create_oauth_user(username, avatar_url, user_id=user_id)
    except Exception as exc:
        message = str(exc).lower()
        if not (
            isinstance(exc, sqlite3.IntegrityError)
            or "unique" in message
            or "duplicate" in message
            or "already exists" in message
        ):
            raise

        user = user_db.get_by_id(user_id)
        if user is not None:
            return user

        logger.warning(
            "local user auto-provision conflict: user_id=%s username=%s avatar_url=%s error=%s",
            user_id,
            username,
            avatar_url,
            exc,
        )
        return None


def _wrap_casdoor_context_if_present(
    user: User,
    payload: dict[str, Any],
) -> AuthenticatedUser | None:
    # 用 provider 字段识别 casdoor 登录（不再依赖 type——type 在跨 app 协议里
    # 统一为 "login"）。没有 provider_token 也视为不是 casdoor 上下文。
    if (
        payload.get("provider") != "casdoor"
        or not isinstance(payload.get("provider_token"), str)
    ):
        return None

    provider_token = payload["provider_token"].strip()
    if not provider_token:
        return None

    return AuthenticatedUser(
        user_id=user.id,
        username=user.username,
        avatar_url=user.avatar_url,
        auth_type="casdoor",
        token=provider_token,
        claims=payload,
    )


def resolve_authenticated_user(token: str, user_db: UserDB) -> AuthenticatedUser | None:
    payload = verify_token(token)
    if payload is not None:
        user_id = payload.get("sub")
        if isinstance(user_id, str) and user_id.strip():
            normalized_user_id = user_id.strip()
            user = user_db.get_by_id(normalized_user_id)
            if user is None:
                username = payload.get("username")
                if isinstance(username, str) and username.strip():
                    user = ensure_local_user_by_id(
                        user_db,
                        normalized_user_id,
                        username.strip(),
                    )
                    if user is not None:
                        wrapped_auth = _wrap_casdoor_context_if_present(user, payload)
                        if wrapped_auth is not None:
                            return wrapped_auth
                        return AuthenticatedUser(
                            user_id=user.id,
                            username=user.username,
                            avatar_url=user.avatar_url,
                            auth_type="local",
                            token=token,
                            claims=payload,
                        )
            if user is not None:
                wrapped_auth = _wrap_casdoor_context_if_present(user, payload)
                if wrapped_auth is not None:
                    return wrapped_auth
                return AuthenticatedUser(
                    user_id=user.id,
                    username=user.username,
                    avatar_url=user.avatar_url,
                    auth_type="local",
                    token=token,
                    claims=payload,
                )

    verifier = get_casdoor_token_verifier()
    if verifier is None:
        return None

    claims = verifier.verify(token)
    if claims is None:
        return None

    casdoor_sub = claims.get("sub")
    if not isinstance(casdoor_sub, str) or not casdoor_sub:
        return None

    user = ensure_casdoor_user(
        user_db,
        casdoor_sub,
        _claims_username(claims),
        _claims_avatar_url(claims),
    )
    return AuthenticatedUser(
        user_id=user.id,
        username=user.username,
        avatar_url=user.avatar_url,
        auth_type="casdoor",
        token=token,
        claims=claims,
    )
