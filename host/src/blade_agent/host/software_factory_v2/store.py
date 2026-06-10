"""SQLite-backed store for software factory v2 projects."""

from __future__ import annotations

import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

from .models import FactoryV2Project, FactoryV2Session
from .schema import ensure_v2_schema


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _row_to_project(row: sqlite3.Row) -> FactoryV2Project:
    return FactoryV2Project(
        id=row["id"],
        user_id=row["user_id"],
        name=row["name"],
        description=row["description"],
        dir_path=row["dir_path"],
        create_mode=row["create_mode"],
        gitea_repo=row["gitea_repo"],
        status=row["status"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


def _row_to_session(row: sqlite3.Row) -> FactoryV2Session:
    return FactoryV2Session(
        id=row["id"],
        project_id=row["project_id"],
        session_id=row["session_id"],
        session_type=row["session_type"],
        label=row["label"],
        solution_id=row["solution_id"],
        biz_role_id=row["biz_role_id"],
        created_at=row["created_at"],
    )


class FactoryV2Store:
    """SQLite-backed project store for factory v2."""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._external_conn = conn
        self._lock = threading.RLock()
        with self._connection() as c:
            ensure_v2_schema(c)

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        if self._external_conn is not None:
            yield self._external_conn
            return
        conn = sqlite3.connect(str(self._db_path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    # ── CRUD ────────────────────────────────────────────────────────────────

    def list_for_user(self, user_id: str) -> list[FactoryV2Project]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                "SELECT * FROM software_factory_v2_project WHERE user_id = ? ORDER BY created_at DESC",
                (user_id,),
            ).fetchall()
            return [_row_to_project(r) for r in rows]

    def get_for_user(self, project_id: int, user_id: str) -> FactoryV2Project | None:
        with self._lock, self._connection() as conn:
            row = conn.execute(
                "SELECT * FROM software_factory_v2_project WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            ).fetchone()
            return _row_to_project(row) if row else None

    def create(
        self,
        user_id: str,
        name: str,
        description: str,
        dir_path: str,
        create_mode: str,
        gitea_repo: str = "",
    ) -> FactoryV2Project:
        now = _now_iso()
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                """
                INSERT INTO software_factory_v2_project
                    (user_id, name, description, dir_path, create_mode, gitea_repo, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                """,
                (user_id, name, description, dir_path, create_mode, gitea_repo, now, now),
            )
            row = conn.execute(
                "SELECT * FROM software_factory_v2_project WHERE id = ? AND user_id = ?",
                (cur.lastrowid, user_id),
            ).fetchone()
            return _row_to_project(row)  # type: ignore[arg-type]

    def update_for_user(
        self,
        project_id: int,
        user_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
    ) -> FactoryV2Project | None:
        sets: list[str] = []
        params: list[str | int] = []
        if name is not None:
            sets.append("name = ?")
            params.append(name)
        if description is not None:
            sets.append("description = ?")
            params.append(description)
        if not sets:
            return self.get_for_user(project_id, user_id)
        sets.append("updated_at = ?")
        params.append(_now_iso())
        params.extend([project_id, user_id])
        with self._lock, self._connection() as conn:
            conn.execute(
                f"UPDATE software_factory_v2_project SET {', '.join(sets)} WHERE id = ? AND user_id = ?",
                params,
            )
            row = conn.execute(
                "SELECT * FROM software_factory_v2_project WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            ).fetchone()
            return _row_to_project(row) if row else None

    def delete_for_user(self, project_id: int, user_id: str) -> bool:
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                "DELETE FROM software_factory_v2_project WHERE id = ? AND user_id = ?",
                (project_id, user_id),
            )
            return cur.rowcount > 0

    # ── Sessions ────────────────────────────────────────────────────────────

    def list_sessions(self, project_id: int) -> list[FactoryV2Session]:
        with self._lock, self._connection() as conn:
            rows = conn.execute(
                "SELECT * FROM software_factory_v2_session WHERE project_id = ? ORDER BY created_at ASC",
                (project_id,),
            ).fetchall()
            return [_row_to_session(r) for r in rows]

    def add_session(
        self,
        project_id: int,
        session_id: str,
        session_type: str,
        label: str,
        solution_id: str,
        biz_role_id: str,
    ) -> FactoryV2Session:
        now = _now_iso()
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                """
                INSERT INTO software_factory_v2_session
                    (project_id, session_id, session_type, label, solution_id, biz_role_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (project_id, session_id, session_type, label, solution_id, biz_role_id, now),
            )
            row = conn.execute(
                "SELECT * FROM software_factory_v2_session WHERE id = ?",
                (cur.lastrowid,),
            ).fetchone()
            return _row_to_session(row)  # type: ignore[arg-type]

    def remove_session(self, project_id: int, session_id: str) -> bool:
        with self._lock, self._connection() as conn:
            cur = conn.execute(
                "DELETE FROM software_factory_v2_session WHERE project_id = ? AND session_id = ?",
                (project_id, session_id),
            )
            return cur.rowcount > 0
