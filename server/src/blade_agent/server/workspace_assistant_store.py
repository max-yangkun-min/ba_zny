"""Workspace assistant session bindings."""

from __future__ import annotations

from contextlib import contextmanager
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path


class WorkspaceAssistantSessionStore:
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
            CREATE TABLE IF NOT EXISTS prod_workspace_assistant_session (
                user_id TEXT NOT NULL,
                workspace_id TEXT NOT NULL,
                biz_role_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (user_id, workspace_id, biz_role_id)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_prod_workspace_assistant_session_session
            ON prod_workspace_assistant_session(session_id)
            """
        )
        conn.commit()

    def get_session(
        self,
        *,
        user_id: str,
        workspace_id: str,
        biz_role_id: str,
    ) -> dict[str, str | None]:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT user_id, workspace_id, biz_role_id, session_id, created_at, updated_at
                FROM prod_workspace_assistant_session
                WHERE user_id = ? AND workspace_id = ? AND biz_role_id = ?
                """,
                (user_id, workspace_id, biz_role_id),
            ).fetchone()
        if row is None:
            return {
                "user_id": user_id,
                "workspace_id": workspace_id,
                "biz_role_id": biz_role_id,
                "session_id": None,
                "created_at": None,
                "updated_at": None,
            }
        return {
            "user_id": str(row[0]),
            "workspace_id": str(row[1]),
            "biz_role_id": str(row[2]),
            "session_id": str(row[3]),
            "created_at": str(row[4]),
            "updated_at": str(row[5]),
        }

    def upsert_session(
        self,
        *,
        user_id: str,
        workspace_id: str,
        biz_role_id: str,
        session_id: str,
    ) -> dict[str, str | None]:
        now = datetime.now(timezone.utc).isoformat()
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO prod_workspace_assistant_session (
                    user_id, workspace_id, biz_role_id, session_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(user_id, workspace_id, biz_role_id) DO UPDATE SET
                    session_id = excluded.session_id,
                    updated_at = excluded.updated_at
                """,
                (user_id, workspace_id, biz_role_id, session_id, now, now),
            )
            conn.commit()
        return self.get_session(user_id=user_id, workspace_id=workspace_id, biz_role_id=biz_role_id)
