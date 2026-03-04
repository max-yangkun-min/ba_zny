"""User authentication: JWT + bcrypt + SQLite."""

from __future__ import annotations

import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path

import os

import bcrypt
import jwt
from pydantic import BaseModel

JWT_SECRET = os.environ.get("JWT_SECRET", "agent-dev-secret")
JWT_ALGORITHM = "HS256"


class User(BaseModel):
    id: str
    username: str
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
        return User(id=user_id, username=username, created_at=datetime.fromisoformat(now))

    def verify(self, username: str, password: str) -> User | None:
        row = self._conn.execute(
            "SELECT id, username, password_hash, created_at FROM users WHERE username = ?",
            (username,),
        ).fetchone()
        if not row:
            return None
        uid, uname, pw_hash, created = row
        if not bcrypt.checkpw(password.encode(), pw_hash.encode()):
            return None
        return User(id=uid, username=uname, created_at=datetime.fromisoformat(created))

    def get_by_id(self, user_id: str) -> User | None:
        row = self._conn.execute(
            "SELECT id, username, created_at FROM users WHERE id = ?", (user_id,)
        ).fetchone()
        if not row:
            return None
        return User(id=row[0], username=row[1], created_at=datetime.fromisoformat(row[2]))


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
