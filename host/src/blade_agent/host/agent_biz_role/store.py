"""SQLite store for prod agent biz-role templates."""

from __future__ import annotations

from contextlib import contextmanager
import json
import sqlite3
import threading
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


@dataclass(frozen=True, slots=True)
class AgentBizRoleRecord:
    id: str
    user_id: str
    name: str
    icon: str
    agent_id: str
    solution_id: str
    biz_role_id: str
    agent_template: str
    initial_mode: str | None
    skills: list[str]
    skills_data: dict[str, Any]
    skills_data_raw: dict[str, str]
    init_script: str
    layout_type: str
    preview_urls: list[dict[str, str]]
    runtime_provider: str
    visibility: str
    instructions: str
    instantiated: bool
    instantiated_agent_id: str | None
    instantiated_at: str | None
    instantiate_error: str | None
    created_at: str
    updated_at: str


class AgentBizRoleStore:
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
            CREATE TABLE IF NOT EXISTS agent_biz_role (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                icon TEXT NOT NULL DEFAULT '',
                agent_id TEXT NOT NULL,
                solution_id TEXT NOT NULL,
                biz_role_id TEXT NOT NULL,
                agent_template TEXT NOT NULL DEFAULT '',
                initial_mode TEXT,
                skills_json TEXT NOT NULL DEFAULT '[]',
                skills_data_json TEXT NOT NULL DEFAULT '{}',
                skills_data_raw_json TEXT NOT NULL DEFAULT '{}',
                init_script TEXT NOT NULL DEFAULT '',
                layout_type TEXT NOT NULL DEFAULT 'default',
                preview_urls_json TEXT NOT NULL DEFAULT '[]',
                runtime_provider TEXT NOT NULL DEFAULT '',
                visibility TEXT NOT NULL DEFAULT 'workspace',
                instructions TEXT NOT NULL DEFAULT '',
                instantiated INTEGER NOT NULL DEFAULT 0,
                instantiated_agent_id TEXT,
                instantiated_at TEXT,
                instantiate_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        self._ensure_column(conn, "agent_biz_role", "runtime_provider", "TEXT NOT NULL DEFAULT ''")
        self._ensure_column(conn, "agent_biz_role", "icon", "TEXT NOT NULL DEFAULT ''")
        self._ensure_column(conn, "agent_biz_role", "instantiated", "INTEGER NOT NULL DEFAULT 0")
        self._ensure_column(conn, "agent_biz_role", "instantiated_agent_id", "TEXT")
        self._ensure_column(conn, "agent_biz_role", "instantiated_at", "TEXT")
        self._ensure_column(conn, "agent_biz_role", "instantiate_error", "TEXT")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS agent_biz_role_solution (
                solution_id TEXT PRIMARY KEY,
                solution_name TEXT NOT NULL,
                layout_type TEXT NOT NULL,
                initial_mode TEXT,
                role_ids_json TEXT NOT NULL DEFAULT '[]',
                synced_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_agent_biz_role_user_created "
            "ON agent_biz_role(user_id, created_at DESC)"
        )
        conn.commit()

    def _ensure_column(self, conn: sqlite3.Connection, table: str, column: str, ddl: str) -> None:
        columns = {
            str(row[1]).strip()
            for row in conn.execute(f"PRAGMA table_info({table})").fetchall()
            if len(row) > 1
        }
        if column in columns:
            return
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")

    def sync_builtin_solutions(self, items: list[dict[str, Any]]) -> int:
        now = datetime.now(timezone.utc).isoformat()
        synced = 0
        with self._lock:
            with self._connection() as conn:
                for item in items:
                    solution_id = str(item.get("solution_id") or "").strip()
                    if not solution_id:
                        continue
                    exists = conn.execute(
                        "SELECT 1 FROM agent_biz_role_solution WHERE solution_id = ?",
                        (solution_id,),
                    ).fetchone()
                    if exists is not None:
                        continue
                    conn.execute(
                        """
                        INSERT INTO agent_biz_role_solution (
                            solution_id, solution_name, layout_type, initial_mode, role_ids_json, synced_at
                        ) VALUES (?, ?, ?, ?, ?, ?)
                        """,
                        (
                            solution_id,
                            str(item.get("solution_name") or solution_id),
                            str(item.get("layout_type") or "default"),
                            str(item.get("initial_mode") or "") or None,
                            json.dumps(item.get("role_ids") or [], ensure_ascii=False),
                            now,
                        ),
                    )
                    synced += 1
                conn.commit()
        return synced

    def create(
        self,
        *,
        user_id: str,
        name: str,
        icon: str,
        agent_id: str | None,
        solution_id: str,
        biz_role_id: str,
        agent_template: str,
        initial_mode: str | None,
        skills: list[str],
        skills_data: dict[str, Any],
        skills_data_raw: dict[str, str],
        init_script: str,
        layout_type: str,
        preview_urls: list[dict[str, str]],
        runtime_provider: str,
        visibility: str,
        instructions: str,
    ) -> AgentBizRoleRecord:
        now = datetime.now(timezone.utc).isoformat()
        record_id = f"abr_{uuid.uuid4().hex[:12]}"
        resolved_agent_id = (agent_id or "").strip() or f"agent_{uuid.uuid4().hex[:12]}"
        with self._lock:
            with self._connection() as conn:
                conn.execute(
                    """
                    INSERT INTO agent_biz_role (
                        id, user_id, name, icon, agent_id, solution_id, biz_role_id, agent_template, initial_mode,
                        skills_json, skills_data_json, skills_data_raw_json, init_script, layout_type,
                        preview_urls_json, runtime_provider, visibility, instructions, instantiated,
                        instantiated_agent_id, instantiated_at, instantiate_error, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        record_id, user_id, name, icon, resolved_agent_id, solution_id, biz_role_id, agent_template,
                        initial_mode, json.dumps(skills, ensure_ascii=False),
                        json.dumps(skills_data, ensure_ascii=False),
                        json.dumps(skills_data_raw, ensure_ascii=False),
                        init_script, layout_type, json.dumps(preview_urls, ensure_ascii=False),
                        runtime_provider, visibility, instructions, 0, None, None, None, now, now,
                    ),
                )
                conn.commit()
        return self.get(record_id, user_id=user_id)

    def set_instantiation_result(
        self,
        record_id: str,
        *,
        user_id: str,
        instantiated: bool,
        instantiated_agent_id: str | None,
        instantiate_error: str | None,
    ) -> AgentBizRoleRecord:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                result = conn.execute(
                    """
                    UPDATE agent_biz_role
                    SET instantiated = ?, instantiated_agent_id = ?, instantiated_at = ?, instantiate_error = ?,
                        updated_at = ?
                    WHERE id = ? AND user_id = ?
                    """,
                    (
                        1 if instantiated else 0,
                        (instantiated_agent_id or "").strip() or None,
                        now if instantiated else None,
                        (instantiate_error or "").strip() or None,
                        now,
                        record_id,
                        user_id,
                    ),
                )
                if result.rowcount == 0:
                    raise KeyError(record_id)
                conn.commit()
        return self.get(record_id, user_id=user_id)

    def update(
        self,
        record_id: str,
        *,
        user_id: str,
        name: str,
        icon: str,
        solution_id: str,
        biz_role_id: str,
        agent_template: str,
        initial_mode: str | None,
        skills: list[str],
        skills_data: dict[str, Any],
        skills_data_raw: dict[str, str],
        init_script: str,
        layout_type: str,
        preview_urls: list[dict[str, str]],
        runtime_provider: str,
    ) -> AgentBizRoleRecord:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                result = conn.execute(
                    """
                    UPDATE agent_biz_role
                    SET name = ?, icon = ?, solution_id = ?, biz_role_id = ?, agent_template = ?, initial_mode = ?,
                        skills_json = ?, skills_data_json = ?, skills_data_raw_json = ?, init_script = ?,
                        layout_type = ?, preview_urls_json = ?, runtime_provider = ?, updated_at = ?
                    WHERE id = ? AND user_id = ?
                    """,
                    (
                        name,
                        icon,
                        solution_id,
                        biz_role_id,
                        agent_template,
                        initial_mode,
                        json.dumps(skills, ensure_ascii=False),
                        json.dumps(skills_data, ensure_ascii=False),
                        json.dumps(skills_data_raw, ensure_ascii=False),
                        init_script,
                        layout_type,
                        json.dumps(preview_urls, ensure_ascii=False),
                        runtime_provider,
                        now,
                        record_id,
                        user_id,
                    ),
                )
                if result.rowcount == 0:
                    raise KeyError(record_id)
                conn.commit()
        return self.get(record_id, user_id=user_id)

    def delete(self, record_id: str, *, user_id: str) -> None:
        with self._lock:
            with self._connection() as conn:
                result = conn.execute(
                    "DELETE FROM agent_biz_role WHERE id = ? AND user_id = ?",
                    (record_id, user_id),
                )
                if result.rowcount == 0:
                    raise KeyError(record_id)
                conn.commit()

    def list_for_user(self, user_id: str) -> list[AgentBizRoleRecord]:
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT id, user_id, name, icon, agent_id, solution_id, biz_role_id, agent_template, initial_mode,
                       skills_json, skills_data_json, skills_data_raw_json, init_script, layout_type,
                       preview_urls_json, runtime_provider, visibility, instructions, instantiated,
                       instantiated_agent_id, instantiated_at, instantiate_error, created_at, updated_at
                FROM agent_biz_role
                WHERE user_id = ?
                ORDER BY created_at DESC, id DESC
                """,
                (user_id,),
            ).fetchall()
        return [self._row_to_record(row) for row in rows]

    def get(self, record_id: str, *, user_id: str) -> AgentBizRoleRecord:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT id, user_id, name, icon, agent_id, solution_id, biz_role_id, agent_template, initial_mode,
                       skills_json, skills_data_json, skills_data_raw_json, init_script, layout_type,
                       preview_urls_json, runtime_provider, visibility, instructions, instantiated,
                       instantiated_agent_id, instantiated_at, instantiate_error, created_at, updated_at
                FROM agent_biz_role
                WHERE id = ? AND user_id = ?
                """,
                (record_id, user_id),
            ).fetchone()
        if row is None:
            raise KeyError(record_id)
        return self._row_to_record(row)

    def _row_to_record(self, row: tuple[object, ...]) -> AgentBizRoleRecord:
        def _decode_list(value: object) -> list[Any]:
            if not isinstance(value, str):
                return []
            try:
                decoded = json.loads(value)
            except json.JSONDecodeError:
                return []
            return decoded if isinstance(decoded, list) else []

        def _decode_dict(value: object) -> dict[str, Any]:
            if not isinstance(value, str):
                return {}
            try:
                decoded = json.loads(value)
            except json.JSONDecodeError:
                return {}
            return decoded if isinstance(decoded, dict) else {}

        preview_urls: list[dict[str, str]] = []
        for item in _decode_list(row[14]):
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            url = str(item.get("url") or "").strip()
            if name and url:
                preview_urls.append({"name": name, "url": url})

        skills = [str(item).strip() for item in _decode_list(row[9]) if str(item).strip()]
        skills_data_raw = {
            str(key): str(value)
            for key, value in _decode_dict(row[11]).items()
        }
        return AgentBizRoleRecord(
            id=str(row[0]),
            user_id=str(row[1]),
            name=str(row[2]),
            icon=str(row[3]),
            agent_id=str(row[4]),
            solution_id=str(row[5]),
            biz_role_id=str(row[6]),
            agent_template=str(row[7]),
            initial_mode=(str(row[8]) if row[8] is not None else None),
            skills=skills,
            skills_data=_decode_dict(row[10]),
            skills_data_raw=skills_data_raw,
            init_script=str(row[12]),
            layout_type=str(row[13]),
            preview_urls=preview_urls,
            runtime_provider=str(row[15]),
            visibility=str(row[16]),
            instructions=str(row[17]),
            instantiated=bool(int(row[18] or 0)),
            instantiated_agent_id=str(row[19]) if row[19] is not None else None,
            instantiated_at=str(row[20]) if row[20] is not None else None,
            instantiate_error=str(row[21]) if row[21] is not None else None,
            created_at=str(row[22]),
            updated_at=str(row[23]),
        )
