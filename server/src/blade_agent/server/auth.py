"""User authentication: JWT + bcrypt + SQLite."""

from __future__ import annotations

import os
import secrets
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path

import bcrypt
import jwt
from pydantic import BaseModel

from .oauth.models import OAuthUserInfo

JWT_SECRET = os.environ.get("JWT_SECRET", "agent-dev-secret-change-me-32bytes")
JWT_ALGORITHM = "HS256"


class User(BaseModel):
    id: str
    username: str
    avatar_url: str | None = None
    created_at: datetime


class UserDB:
    """SQLite-backed user store. Uses the same DB as sessions."""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        if conn is not None:
            self._conn = conn
        else:
            self._conn = sqlite3.connect(str(db_path), timeout=10, check_same_thread=False)
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA busy_timeout=5000")
        self._conn.execute(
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
            self._conn.execute("ALTER TABLE users ADD COLUMN avatar_url TEXT")
        except sqlite3.OperationalError as e:
            if "duplicate column name" not in str(e).lower():
                raise
        self._conn.execute(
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
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user_id ON oauth_accounts(user_id)"
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_oauth_accounts_union_id ON oauth_accounts(union_id)"
        )
        self._conn.execute(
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
        self._conn.commit()

    def create(self, username: str, password: str) -> User:
        user_id = uuid.uuid4().hex[:12]
        now = datetime.now(timezone.utc).isoformat()
        pw_hash = bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()
        try:
            self._conn.execute(
                "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)",
                (user_id, username, pw_hash, now),
            )
            self._conn.commit()
        except sqlite3.IntegrityError:
            raise ValueError(f"Username '{username}' already exists")
        return User(
            id=user_id,
            username=username,
            avatar_url=None,
            created_at=datetime.fromisoformat(now),
        )

    def verify(self, username: str, password: str) -> User | None:
        row = self._conn.execute(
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
        row = self._conn.execute(
            "SELECT id, username, avatar_url, created_at FROM users WHERE id = ?", (user_id,)
        ).fetchone()
        if not row:
            return None
        return User(
            id=row[0],
            username=row[1],
            avatar_url=row[2],
            created_at=datetime.fromisoformat(row[3]),
        )

    def create_oauth_user(self, username: str, avatar_url: str | None = None) -> User:
        user_id = uuid.uuid4().hex[:12]
        now = datetime.now(timezone.utc).isoformat()
        try:
            self._conn.execute(
                """
                INSERT INTO users (id, username, password_hash, avatar_url, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (user_id, username, "", avatar_url, now),
            )
            self._conn.commit()
        except sqlite3.IntegrityError:
            raise ValueError(f"Username '{username}' already exists")
        return User(
            id=user_id,
            username=username,
            avatar_url=avatar_url,
            created_at=datetime.fromisoformat(now),
        )

    def find_or_create_oauth_user(self, provider: str, info: OAuthUserInfo) -> User:
        row = self._conn.execute(
            """
            SELECT user_id
            FROM oauth_accounts
            WHERE provider = ? AND provider_user_id = ?
            """,
            (provider, info.provider_user_id),
        ).fetchone()
        if row:
            existing_user_id: str = row[0]
            self.link_oauth(existing_user_id, provider, info)
            self.update_avatar(existing_user_id, info.avatar_url)
            user = self.get_by_id(existing_user_id)
            if user is None:
                raise ValueError(f"User '{existing_user_id}' not found for OAuth account")
            return user

        user_id: str | None = None
        if info.union_id:
            row = self._conn.execute(
                """
                SELECT user_id
                FROM oauth_accounts
                WHERE union_id = ?
                ORDER BY id ASC
                LIMIT 1
                """,
                (info.union_id,),
            ).fetchone()
            if row:
                user_id = row[0]

        if user_id is None:
            username = self.ensure_unique_username(info.username)
            user = self.create_oauth_user(username, info.avatar_url)
            user_id = user.id
        resolved_user_id: str = user_id
        self.link_oauth(resolved_user_id, provider, info)
        self.update_avatar(resolved_user_id, info.avatar_url)
        user = self.get_by_id(resolved_user_id)
        if user is None:
            raise ValueError(f"User '{user_id}' not found after OAuth login")
        return user

    def link_oauth(self, user_id: str, provider: str, info: OAuthUserInfo) -> None:
        existing = self._conn.execute(
            """
            SELECT user_id
            FROM oauth_accounts
            WHERE provider = ? AND provider_user_id = ?
            """,
            (provider, info.provider_user_id),
        ).fetchone()
        if existing:
            self._conn.execute(
                """
                UPDATE oauth_accounts
                SET union_id = ?,
                    provider_username = ?,
                    avatar_url = ?
                WHERE provider = ? AND provider_user_id = ?
                """,
                (
                    info.union_id,
                    info.username,
                    info.avatar_url,
                    provider,
                    info.provider_user_id,
                ),
            )
            self._conn.commit()
            return

        now = datetime.now(timezone.utc).isoformat()
        self._conn.execute(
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
        self._conn.commit()

    def update_avatar(self, user_id: str, avatar_url: str | None) -> None:
        self._conn.execute(
            "UPDATE users SET avatar_url = ? WHERE id = ?",
            (avatar_url, user_id),
        )
        self._conn.commit()

    def ensure_unique_username(self, base_name: str) -> str:
        candidate = base_name.strip() or "user"
        if not self._conn.execute(
            "SELECT 1 FROM users WHERE username = ?",
            (candidate,),
        ).fetchone():
            return candidate

        while True:
            candidate = f"{base_name.strip() or 'user'}_{secrets.token_hex(2)}"
            if not self._conn.execute(
                "SELECT 1 FROM users WHERE username = ?",
                (candidate,),
            ).fetchone():
                return candidate


def create_token(user: User) -> str:
    return jwt.encode(
        {"sub": user.id, "username": user.username},
        JWT_SECRET,
        algorithm=JWT_ALGORITHM,
    )


def verify_token(token: str) -> dict | None:
    try:
        return jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
    except jwt.InvalidTokenError:
        return None
