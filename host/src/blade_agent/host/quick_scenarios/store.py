"""SQLite-backed store for home quick scenarios."""

from __future__ import annotations

from contextlib import contextmanager
import json
import sqlite3
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path


@dataclass(frozen=True, slots=True)
class QuickScenario:
    id: int
    user_id: str
    name: str
    prompt_template: str
    skills: list[str]
    preview_urls: list[dict[str, str]]
    init_script: str
    icon: str
    created_at: str
    updated_at: str


class QuickScenarioStore:
    """SQLite-backed quick scenario store. Uses the same DB as sessions."""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._external_conn = conn
        self._lock = threading.RLock()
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
            with self._lock:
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
            CREATE TABLE IF NOT EXISTS quick_scenarios (
                id              INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id         TEXT NOT NULL,
                name            TEXT NOT NULL,
                prompt_template TEXT NOT NULL,
                skills_json     TEXT NOT NULL DEFAULT '[]',
                preview_urls_json TEXT NOT NULL DEFAULT '[]',
                init_script     TEXT NOT NULL DEFAULT '',
                icon            TEXT NOT NULL DEFAULT '✨',
                created_at      TEXT NOT NULL,
                updated_at      TEXT NOT NULL
            )
            """
        )
        columns = {
            row[1]
            for row in conn.execute(
                "PRAGMA table_info(quick_scenarios)"
            ).fetchall()
        }
        if "preview_urls_json" not in columns:
            conn.execute(
                "ALTER TABLE quick_scenarios ADD COLUMN preview_urls_json TEXT NOT NULL DEFAULT '[]'"
            )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_quick_scenarios_user_created "
            "ON quick_scenarios(user_id, created_at DESC)"
        )
        conn.commit()

    def list_for_user(self, user_id: str) -> list[QuickScenario]:
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT id, user_id, name, prompt_template, skills_json, preview_urls_json, init_script,
                       icon, created_at, updated_at
                FROM quick_scenarios
                WHERE user_id = ?
                ORDER BY created_at DESC, id DESC
                """,
                (user_id,),
            ).fetchall()
        return [self._row_to_record(row) for row in rows]

    def create(
        self,
        *,
        user_id: str,
        name: str,
        prompt_template: str,
        skills: list[str],
        preview_urls: list[dict[str, str]],
        init_script: str,
        icon: str,
    ) -> QuickScenario:
        now = datetime.now(timezone.utc).isoformat()
        skills_json = json.dumps(skills, ensure_ascii=False)
        preview_urls_json = json.dumps(preview_urls, ensure_ascii=False)
        with self._lock:
            with self._connection() as conn:
                cursor = conn.execute(
                    """
                    INSERT INTO quick_scenarios (
                        user_id, name, prompt_template, skills_json, preview_urls_json, init_script, icon, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (user_id, name, prompt_template, skills_json, preview_urls_json, init_script, icon, now, now),
                )
                conn.commit()
                row_id = int(cursor.lastrowid)
        return QuickScenario(
            id=row_id,
            user_id=user_id,
            name=name,
            prompt_template=prompt_template,
            skills=skills,
            preview_urls=preview_urls,
            init_script=init_script,
            icon=icon,
            created_at=now,
            updated_at=now,
        )

    def delete(self, scenario_id: int, *, user_id: str) -> bool:
        with self._lock:
            with self._connection() as conn:
                cursor = conn.execute(
                    "DELETE FROM quick_scenarios WHERE id = ? AND user_id = ?",
                    (scenario_id, user_id),
                )
                conn.commit()
                return cursor.rowcount > 0

    def update(
        self,
        scenario_id: int,
        *,
        user_id: str,
        name: str,
        prompt_template: str,
        skills: list[str],
        preview_urls: list[dict[str, str]],
        init_script: str,
        icon: str,
    ) -> QuickScenario | None:
        now = datetime.now(timezone.utc).isoformat()
        skills_json = json.dumps(skills, ensure_ascii=False)
        preview_urls_json = json.dumps(preview_urls, ensure_ascii=False)
        with self._lock:
            with self._connection() as conn:
                cursor = conn.execute(
                    """
                    UPDATE quick_scenarios
                    SET name = ?,
                        prompt_template = ?,
                        skills_json = ?,
                        preview_urls_json = ?,
                        init_script = ?,
                        icon = ?,
                        updated_at = ?
                    WHERE id = ? AND user_id = ?
                    """,
                    (
                        name,
                        prompt_template,
                        skills_json,
                        preview_urls_json,
                        init_script,
                        icon,
                        now,
                        scenario_id,
                        user_id,
                    ),
                )
                conn.commit()
                if cursor.rowcount <= 0:
                    return None
                row = conn.execute(
                    """
                    SELECT id, user_id, name, prompt_template, skills_json, preview_urls_json, init_script,
                           icon, created_at, updated_at
                    FROM quick_scenarios
                    WHERE id = ? AND user_id = ?
                    """,
                    (scenario_id, user_id),
                ).fetchone()
        if row is None:
            return None
        return self._row_to_record(row)

    def _row_to_record(self, row: tuple[object, ...]) -> QuickScenario:
        raw_skills = row[4]
        raw_preview_urls = row[5]
        skills: list[str] = []
        preview_urls: list[dict[str, str]] = []
        if isinstance(raw_skills, str):
            try:
                decoded = json.loads(raw_skills)
            except json.JSONDecodeError:
                decoded = []
            if isinstance(decoded, list):
                skills = [str(item) for item in decoded if isinstance(item, str) and item.strip()]
        if isinstance(raw_preview_urls, str):
            try:
                decoded_preview_urls = json.loads(raw_preview_urls)
            except json.JSONDecodeError:
                decoded_preview_urls = []
            if isinstance(decoded_preview_urls, list):
                for item in decoded_preview_urls:
                    if not isinstance(item, dict):
                        continue
                    name = str(item.get("name", "")).strip()
                    url = str(item.get("url", "")).strip()
                    if not name or not url:
                        continue
                    preview_urls.append({"name": name, "url": url})

        return QuickScenario(
            id=int(row[0]),
            user_id=str(row[1]),
            name=str(row[2]),
            prompt_template=str(row[3]),
            skills=skills,
            preview_urls=preview_urls,
            init_script=str(row[6]),
            icon=str(row[7]),
            created_at=str(row[8]),
            updated_at=str(row[9]),
        )
