"""SQLite-backed user store and authenticated user model."""

from __future__ import annotations

from contextlib import contextmanager
import json
import secrets
import sqlite3
import threading
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal
from pydantic import BaseModel

from .oauth.models import OAuthUserInfo


# 哨兵 user_id：平台级环境变量桶的归属（所有真实 user_id 为 UUID，不会撞）。
# 平台桶在合并优先级中位于最低，能被用户 global / skill 桶 / runtime_env 等覆盖。
PLATFORM_USER_ID = "__platform__"


class User(BaseModel):
    id: str
    username: str
    avatar_url: str | None = None
    created_at: datetime


@dataclass(frozen=True)
class AuthenticatedUser:
    user_id: str
    username: str
    avatar_url: str | None
    auth_type: Literal["casdoor"] = "casdoor"
    token: str = ""
    claims: dict[str, Any] | None = None


@dataclass(frozen=True)
class OAuthProvisionResult:
    user: User
    was_created: bool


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
                password_hash TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            )
            """
        )
        try:
            conn.execute("ALTER TABLE users ADD COLUMN avatar_url TEXT")
        except sqlite3.OperationalError as exc:
            if "duplicate column name" not in str(exc).lower():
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
            CREATE TABLE IF NOT EXISTS user_preferences (
                user_id TEXT NOT NULL,
                key TEXT NOT NULL,
                value TEXT NOT NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (user_id, key)
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_env_bucket (
                user_id TEXT NOT NULL,
                bucket TEXT NOT NULL,
                env_json TEXT NOT NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (user_id, bucket)
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_admins (
                user_id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_biz_role_whitelist (
                user_id TEXT NOT NULL,
                solution_id TEXT NOT NULL,
                biz_role_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (user_id, solution_id, biz_role_id)
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_api_keys (
                id           TEXT PRIMARY KEY,
                user_id      TEXT NOT NULL,
                name         TEXT NOT NULL,
                key_hash     TEXT NOT NULL UNIQUE,
                key_prefix   TEXT NOT NULL,
                key_suffix   TEXT NOT NULL,
                created_at   TEXT NOT NULL,
                last_used_at TEXT,
                revoked_at   TEXT,
                plaintext    TEXT
            )
            """
        )
        try:
            conn.execute("ALTER TABLE user_api_keys ADD COLUMN plaintext TEXT")
        except sqlite3.OperationalError as exc:
            if "duplicate column name" not in str(exc).lower():
                raise
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_user_api_keys_user "
            "ON user_api_keys(user_id, revoked_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_user_api_keys_hash_active "
            "ON user_api_keys(key_hash) WHERE revoked_at IS NULL"
        )
        conn.commit()

    def ensure_admin_from_env_or_bootstrap(
        self,
        user_id: str,
        *,
        email: str | None = None,
        admin_user_ids: set[str] | None = None,
        admin_emails: set[str] | None = None,
    ) -> bool:
        configured_ids = admin_user_ids if admin_user_ids is not None else _env_set("BLADE_ADMIN_USER_IDS")
        configured_emails = (
            admin_emails if admin_emails is not None else _env_set("BLADE_ADMIN_EMAILS", lower=True)
        )
        normalized_email = (email or "").strip().lower()
        with self._connection() as conn:
            if user_id in configured_ids or (normalized_email and normalized_email in configured_emails):
                self._grant_admin_with_conn(conn, user_id, "env")
                conn.commit()
                return True
            conn.execute("BEGIN IMMEDIATE")
            if self._is_admin_with_conn(conn, user_id):
                conn.commit()
                return True
            if self._admin_count_with_conn(conn) == 0:
                self._grant_admin_with_conn(conn, user_id, "bootstrap")
                conn.commit()
                return True
            conn.commit()
            return False

    def is_admin(self, user_id: str) -> bool:
        with self._connection() as conn:
            return self._is_admin_with_conn(conn, user_id)

    def grant_admin(self, user_id: str, *, source: str = "manual") -> None:
        with self._connection() as conn:
            self._grant_admin_with_conn(conn, user_id, source)
            conn.commit()

    def revoke_admin(self, user_id: str) -> None:
        with self._connection() as conn:
            if self._admin_count_with_conn(conn) <= 1 and self._is_admin_with_conn(conn, user_id):
                raise ValueError("cannot revoke the last admin")
            conn.execute("DELETE FROM user_admins WHERE user_id = ?", (user_id,))
            conn.commit()

    def list_admins(self) -> list[dict[str, str]]:
        with self._connection() as conn:
            rows = conn.execute(
                "SELECT user_id, source, created_at FROM user_admins ORDER BY created_at ASC"
            ).fetchall()
        return [{"user_id": str(row[0]), "source": str(row[1]), "created_at": str(row[2])} for row in rows]

    def get_biz_role_whitelist(self, user_id: str, solution_id: str) -> list[str] | None:
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT biz_role_id FROM user_biz_role_whitelist
                WHERE user_id = ? AND solution_id = ?
                ORDER BY biz_role_id ASC
                """,
                (user_id, solution_id),
            ).fetchall()
        return None if not rows else [str(row[0]) for row in rows]

    def set_biz_role_whitelist(
        self,
        user_id: str,
        solution_id: str,
        biz_role_ids: list[str],
    ) -> None:
        now = datetime.now(timezone.utc).isoformat()
        unique_ids = sorted({role_id.strip() for role_id in biz_role_ids if role_id.strip()})
        with self._connection() as conn:
            conn.execute(
                "DELETE FROM user_biz_role_whitelist WHERE user_id = ? AND solution_id = ?",
                (user_id, solution_id),
            )
            conn.executemany(
                """
                INSERT INTO user_biz_role_whitelist (user_id, solution_id, biz_role_id, created_at)
                VALUES (?, ?, ?, ?)
                """,
                [(user_id, solution_id, role_id, now) for role_id in unique_ids],
            )
            conn.commit()

    def get_preference(self, user_id: str, key: str) -> str | None:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT value FROM user_preferences WHERE user_id = ? AND key = ?",
                (user_id, key),
            ).fetchone()
            return None if row is None else str(row[0])

    def set_preference(self, user_id: str, key: str, value: str) -> None:
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO user_preferences (user_id, key, value, updated_at)
                VALUES (?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(user_id, key) DO UPDATE SET
                    value = excluded.value,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (user_id, key, value),
            )
            conn.commit()

    def get_env_bucket(self, user_id: str, bucket: str) -> dict[str, str]:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT env_json FROM user_env_bucket WHERE user_id = ? AND bucket = ?",
                (user_id, bucket),
            ).fetchone()
        if row is None:
            return {}
        try:
            parsed = json.loads(str(row[0]))
        except (ValueError, TypeError):
            return {}
        if not isinstance(parsed, dict):
            return {}
        return {str(k): str(v) for k, v in parsed.items()}

    def set_env_bucket(self, user_id: str, bucket: str, env: dict[str, str]) -> None:
        env_json = json.dumps({str(k): str(v) for k, v in env.items()}, ensure_ascii=False)
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO user_env_bucket (user_id, bucket, env_json, updated_at)
                VALUES (?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(user_id, bucket) DO UPDATE SET
                    env_json = excluded.env_json,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (user_id, bucket, env_json),
            )
            conn.commit()

    def list_env_buckets(self, user_id: str) -> dict[str, dict[str, str]]:
        with self._connection() as conn:
            rows = conn.execute(
                "SELECT bucket, env_json FROM user_env_bucket WHERE user_id = ? ORDER BY bucket ASC",
                (user_id,),
            ).fetchall()
        result: dict[str, dict[str, str]] = {}
        for bucket, env_json in rows:
            try:
                parsed = json.loads(str(env_json))
            except (ValueError, TypeError):
                continue
            if isinstance(parsed, dict):
                result[str(bucket)] = {str(k): str(v) for k, v in parsed.items()}
        return result

    def delete_env_bucket(self, user_id: str, bucket: str) -> None:
        with self._connection() as conn:
            conn.execute(
                "DELETE FROM user_env_bucket WHERE user_id = ? AND bucket = ?",
                (user_id, bucket),
            )
            conn.commit()

    def get_by_id(self, user_id: str) -> User | None:
        with self._connection() as conn:
            return self._get_by_id_with_conn(conn, user_id)

    def list_user_ids(self) -> list[str]:
        with self._connection() as conn:
            rows = conn.execute("SELECT id FROM users ORDER BY created_at ASC").fetchall()
        return [str(row[0]) for row in rows if row and row[0] is not None]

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
        return self.find_or_create_oauth_user_with_result(provider, info).user

    def find_or_create_oauth_user_with_result(
        self,
        provider: str,
        info: OAuthUserInfo,
    ) -> OAuthProvisionResult:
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
                return OAuthProvisionResult(synced or user, False)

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
            return OAuthProvisionResult(synced or user, True)

    def ensure_casdoor_user(
        self,
        casdoor_sub: str,
        username: str,
        avatar_url: str | None = None,
    ) -> User:
        return self.ensure_casdoor_user_with_result(casdoor_sub, username, avatar_url).user

    def ensure_casdoor_user_with_result(
        self,
        casdoor_sub: str,
        username: str,
        avatar_url: str | None = None,
    ) -> OAuthProvisionResult:
        return self.find_or_create_oauth_user_with_result(
            "casdoor",
            OAuthUserInfo(
                provider_user_id=casdoor_sub,
                username=username,
                avatar_url=avatar_url,
            ),
        )

    def get_casdoor_subject_for_user(self, user_id: str) -> str | None:
        """Return the Casdoor subject currently bound to a local user."""
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT provider_user_id
                FROM oauth_accounts
                WHERE provider = 'casdoor' AND user_id = ?
                ORDER BY id ASC
                LIMIT 1
                """,
                (user_id,),
            ).fetchone()
        if row is None or row[0] is None:
            return None
        return str(row[0])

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

    def _grant_admin_with_conn(self, conn: sqlite3.Connection, user_id: str, source: str) -> None:
        conn.execute(
            """
            INSERT INTO user_admins (user_id, source, created_at)
            VALUES (?, ?, ?)
            ON CONFLICT(user_id) DO NOTHING
            """,
            (user_id, source, datetime.now(timezone.utc).isoformat()),
        )

    def _is_admin_with_conn(self, conn: sqlite3.Connection, user_id: str) -> bool:
        row = conn.execute("SELECT 1 FROM user_admins WHERE user_id = ?", (user_id,)).fetchone()
        return row is not None

    def _admin_count_with_conn(self, conn: sqlite3.Connection) -> int:
        row = conn.execute("SELECT COUNT(*) FROM user_admins").fetchone()
        return int(row[0]) if row is not None else 0


def _env_set(name: str, *, lower: bool = False) -> set[str]:
    import os

    values = set()
    for raw in os.environ.get(name, "").split(","):
        value = raw.strip()
        if value:
            values.add(value.lower() if lower else value)
    return values
