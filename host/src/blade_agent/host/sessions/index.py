"""SQLite-backed session index for host-managed sessions."""

from __future__ import annotations

import sqlite3
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from enum import Enum
from pathlib import Path


def _now() -> datetime:
    return datetime.now(timezone.utc)


class SessionStatus(str, Enum):
    CREATED = "created"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    INTERRUPTED = "interrupted"
    WAITING_FOR_INPUT = "waiting_for_input"


@dataclass(frozen=True, slots=True)
class SessionInfo:
    id: str
    intent: str
    status: SessionStatus
    created_at: datetime
    updated_at: datetime
    plan_summary: str | None = None
    user_id: str | None = None


class SessionIndex:
    """SQLite session index stored at ``workspace/.sessions.db``."""

    def __init__(self, workspace: Path) -> None:
        self._workspace = workspace
        self._db_path = workspace / ".sessions.db"
        self._lock = threading.Lock()
        workspace.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(
            str(self._db_path),
            timeout=10,
            check_same_thread=False,
        )
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA busy_timeout=5000")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                intent TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'created',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                plan_summary TEXT
            )
            """
        )
        cols = {
            row[1]
            for row in self._conn.execute("PRAGMA table_info(sessions)").fetchall()
        }
        if "user_id" not in cols:
            self._conn.execute("ALTER TABLE sessions ADD COLUMN user_id TEXT")
        self._conn.commit()

    def create(
        self,
        session_id: str,
        intent: str,
        user_id: str | None = None,
    ) -> SessionInfo:
        now = _now()
        now_str = now.isoformat()
        with self._lock:
            self._conn.execute(
                "INSERT INTO sessions (id, intent, status, created_at, updated_at, user_id)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                (
                    session_id,
                    intent,
                    SessionStatus.CREATED.value,
                    now_str,
                    now_str,
                    user_id,
                ),
            )
            self._conn.commit()
        return SessionInfo(
            id=session_id,
            intent=intent,
            status=SessionStatus.CREATED,
            created_at=now,
            updated_at=now,
            user_id=user_id,
        )

    def update_status(
        self,
        session_id: str,
        status: SessionStatus,
        *,
        plan_summary: str | None = None,
    ) -> None:
        now_str = _now().isoformat()
        with self._lock:
            if plan_summary is not None:
                self._conn.execute(
                    "UPDATE sessions SET status=?, updated_at=?, plan_summary=? WHERE id=?",
                    (status.value, now_str, plan_summary, session_id),
                )
            else:
                self._conn.execute(
                    "UPDATE sessions SET status=?, updated_at=? WHERE id=?",
                    (status.value, now_str, session_id),
                )
            self._conn.commit()

    def update_intent(self, session_id: str, intent: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET intent=?, updated_at=? WHERE id=?",
                (intent, _now().isoformat(), session_id),
            )
            self._conn.commit()

    def get(self, session_id: str) -> SessionInfo | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM sessions WHERE id=?",
                (session_id,),
            ).fetchone()
        return None if row is None else self._row_to_info(row)

    def list_all(self, user_id: str | None = None) -> list[SessionInfo]:
        with self._lock:
            if user_id is not None:
                rows = self._conn.execute(
                    "SELECT * FROM sessions WHERE user_id=? ORDER BY created_at DESC",
                    (user_id,),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM sessions ORDER BY created_at DESC"
                ).fetchall()
        return [self._row_to_info(row) for row in rows]

    def list_resumable(self) -> list[SessionInfo]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM sessions WHERE status IN (?, ?) ORDER BY updated_at DESC",
                (SessionStatus.INTERRUPTED.value, SessionStatus.RUNNING.value),
            ).fetchall()
        return [self._row_to_info(row) for row in rows]

    def delete(self, session_id: str) -> bool:
        with self._lock:
            cursor = self._conn.execute("DELETE FROM sessions WHERE id=?", (session_id,))
            self._conn.commit()
        return cursor.rowcount > 0

    def close(self) -> None:
        self._conn.close()

    @staticmethod
    def _row_to_info(row: tuple[object, ...]) -> SessionInfo:
        sid, intent, status, created, updated, summary = row[:6]
        uid = row[6] if len(row) > 6 else None
        return SessionInfo(
            id=str(sid),
            intent=str(intent),
            status=SessionStatus(str(status)),
            created_at=datetime.fromisoformat(str(created).replace("Z", "+00:00")),
            updated_at=datetime.fromisoformat(str(updated).replace("Z", "+00:00")),
            plan_summary=None if summary is None else str(summary),
            user_id=None if uid is None else str(uid),
        )
