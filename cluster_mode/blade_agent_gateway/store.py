from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
import sqlite3
import threading
import time
import zlib
from dataclasses import dataclass


@dataclass(frozen=True)
class UserRoute:
    user_id: str
    instance_key: str
    instance_index: int
    created_at: float
    updated_at: float


class UserRouteStore:
    def __init__(self, db_path: Path, instance_keys: list[str]) -> None:
        self._db_path = db_path
        self._instance_keys = instance_keys
        self._instance_key_set = set(instance_keys)
        self._lock = threading.Lock()
        self._cache: dict[str, str] = {}
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            self._ensure_schema(conn)
            rows = conn.execute("SELECT user_id, instance_key, instance_index FROM user_routes").fetchall()
            for user_id, instance_key, instance_index in rows:
                resolved = self._normalize_instance_key(instance_key, instance_index)
                if resolved is not None:
                    self._cache[str(user_id)] = resolved

    @contextmanager
    def _connect(self):
        conn = sqlite3.connect(
            self._db_path,
            isolation_level=None,
            check_same_thread=False,
            timeout=5.0,
        )
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA busy_timeout=5000")
            yield conn
        finally:
            conn.close()

    def _ensure_schema(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_routes (
                user_id TEXT PRIMARY KEY,
                instance_index INTEGER NOT NULL,
                instance_key TEXT,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            )
            """
        )
        try:
            conn.execute("ALTER TABLE user_routes ADD COLUMN instance_key TEXT")
        except sqlite3.OperationalError as exc:
            if "duplicate column name" not in str(exc).lower():
                raise
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_user_routes_instance ON user_routes(instance_index)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_user_routes_instance_key ON user_routes(instance_key)"
        )

    def instance_for_user(self, user_id: str) -> str:
        cached = self._cache.get(user_id)
        if cached is not None:
            return cached
        with self._lock:
            cached = self._cache.get(user_id)
            if cached is not None:
                return cached
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT instance_key, instance_index FROM user_routes WHERE user_id = ?",
                    (user_id,),
                ).fetchone()
                if row is None:
                    instance_key = self._assign_key(user_id)
                    instance_index = self._index_for_key(instance_key)
                    now = time.time()
                    conn.execute(
                        """
                        INSERT INTO user_routes(user_id, instance_index, instance_key, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?)
                        ON CONFLICT(user_id) DO UPDATE SET
                            instance_index = excluded.instance_index,
                            instance_key = excluded.instance_key,
                            updated_at = excluded.updated_at
                        """,
                        (user_id, instance_index, instance_key, now, now),
                    )
                else:
                    instance_key = self._normalize_instance_key(row[0], row[1])
                    if instance_key is None:
                        instance_key = self._assign_key(user_id)
                    instance_index = self._index_for_key(instance_key)
                    if row[0] != instance_key:
                        conn.execute(
                            """
                            UPDATE user_routes
                            SET instance_index = ?, instance_key = ?, updated_at = ?
                            WHERE user_id = ?
                            """,
                            (instance_index, instance_key, time.time(), user_id),
                        )
            self._cache[user_id] = instance_key
            return instance_key

    def list_routes(self, *, limit: int = 100, offset: int = 0) -> list[UserRoute]:
        limit = max(1, min(limit, 1000))
        offset = max(0, offset)
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT user_id, instance_key, instance_index, created_at, updated_at
                FROM user_routes
                ORDER BY updated_at DESC, user_id ASC
                LIMIT ? OFFSET ?
                """,
                (limit, offset),
            ).fetchall()

        routes: list[UserRoute] = []
        for user_id, instance_key, instance_index, created_at, updated_at in rows:
            resolved = self._normalize_instance_key(instance_key, instance_index)
            if resolved is None:
                continue
            routes.append(
                UserRoute(
                    user_id=str(user_id),
                    instance_key=resolved,
                    instance_index=self._index_for_key(resolved),
                    created_at=float(created_at),
                    updated_at=float(updated_at),
                )
            )
        return routes

    def count_routes(self) -> int:
        with self._connect() as conn:
            return int(conn.execute("SELECT COUNT(*) FROM user_routes").fetchone()[0])

    def _assign_key(self, user_id: str) -> str:
        return self._instance_keys[zlib.crc32(user_id.encode("utf-8")) % len(self._instance_keys)]

    def _index_for_key(self, instance_key: str) -> int:
        return self._instance_keys.index(instance_key)

    def _normalize_instance_key(
        self,
        instance_key: object,
        instance_index: object,
    ) -> str | None:
        if isinstance(instance_key, str) and instance_key in self._instance_key_set:
            return instance_key
        try:
            index = int(instance_index)
        except (TypeError, ValueError):
            return None
        if 0 <= index < len(self._instance_keys):
            return self._instance_keys[index]
        return None
