"""SQLite store for Studio prod_solution and DAG versions."""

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


@dataclass(frozen=True)
class DagDocument:
    """DSL 格式文档：steps 扁平列表，edges 为前端遗留字段（不再使用）。"""
    steps: list[dict[str, Any]]
    viewport: dict[str, Any] | None


class ProdSolutionStore:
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
            CREATE TABLE IF NOT EXISTS prod_solution (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                status TEXT NOT NULL DEFAULT 'draft',
                current_dag_version INTEGER NOT NULL DEFAULT 0,
                created_by TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS prod_solution_dag (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                prod_solution_id TEXT NOT NULL,
                version INTEGER NOT NULL,
                nodes_json TEXT NOT NULL,
                edges_json TEXT NOT NULL,
                viewport_json TEXT,
                change_message TEXT,
                change_type TEXT NOT NULL,
                rollback_from_version INTEGER,
                is_published INTEGER NOT NULL DEFAULT 0,
                created_by TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE(prod_solution_id, version)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_prod_solution_dag_solution_version
            ON prod_solution_dag(prod_solution_id, version DESC)
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS prod_solution_agent_binding_item (
                prod_solution_id TEXT NOT NULL,
                prod_agent_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (prod_solution_id, prod_agent_id)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_prod_solution_agent_binding_item_agent
            ON prod_solution_agent_binding_item(prod_agent_id)
            """
        )
        legacy_tables = {
            str(row[0])
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        if "prod_solution_agent_binding" in legacy_tables:
            conn.execute(
                """
                INSERT OR IGNORE INTO prod_solution_agent_binding_item
                (prod_solution_id, prod_agent_id, created_at, updated_at)
                SELECT prod_solution_id, prod_agent_id, created_at, updated_at
                FROM prod_solution_agent_binding
                """
            )
        self._ensure_column(conn, "prod_solution", "session_id", "TEXT")
        self._ensure_column(conn, "prod_solution", "ai_assist", "INTEGER NOT NULL DEFAULT 0")
        conn.commit()

    @staticmethod
    def _ensure_column(conn: sqlite3.Connection, table: str, name: str, definition: str) -> None:
        cols = {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        if name not in cols:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")

    def list_prod_solutions(self) -> list[dict[str, Any]]:
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT id, name, description, status, current_dag_version, created_by, created_at, updated_at,
                       session_id, ai_assist
                FROM prod_solution
                ORDER BY updated_at DESC
                """
            ).fetchall()
        return [self._row_to_prod_solution(row) for row in rows]

    def create_prod_solution(self, *, name: str, description: str | None, user_id: str, session_id: str | None = None, ai_assist: bool = False) -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        solution_id = f"ps_{uuid.uuid4().hex[:12]}"
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO prod_solution (id, name, description, status, current_dag_version, created_by, created_at, updated_at, session_id, ai_assist)
                VALUES (?, ?, ?, 'draft', 0, ?, ?, ?, ?, ?)
                """,
                (solution_id, name.strip(), (description or "").strip() or None, user_id, now, now, session_id, 1 if ai_assist else 0),
            )
            conn.execute(
                """
                INSERT INTO prod_solution_dag (
                    prod_solution_id, version, nodes_json, edges_json, viewport_json,
                    change_message, change_type, rollback_from_version, is_published, created_by, created_at
                ) VALUES (?, 1, ?, ?, ?, ?, 'save', NULL, 0, ?, ?)
                """,
                (
                    solution_id,
                    json.dumps([
                        {"id": "start", "type": "start", "name": "开始", "next": ["step1"]},
                        {"id": "step1", "type": "task", "name": "步骤 1", "next": ["end"]},
                        {"id": "end", "type": "end", "name": "结束"},
                    ], ensure_ascii=False),
                    json.dumps([], ensure_ascii=False),
                    json.dumps({"x": 0, "y": 0, "zoom": 1}, ensure_ascii=False),
                    "初始化方案",
                    user_id,
                    now,
                ),
            )
            conn.execute(
                "UPDATE prod_solution SET current_dag_version = 1 WHERE id = ?",
                (solution_id,),
            )
            conn.commit()
        return self.get_prod_solution(solution_id)

    def get_prod_solution(self, solution_id: str) -> dict[str, Any]:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT id, name, description, status, current_dag_version, created_by, created_at, updated_at,
                       session_id, ai_assist
                FROM prod_solution
                WHERE id = ?
                """,
                (solution_id,),
            ).fetchone()
        if row is None:
            raise KeyError(solution_id)
        return self._row_to_prod_solution(row)

    def update_prod_solution(
        self,
        solution_id: str,
        *,
        name: str | None,
        description: str | None,
        status: str | None,
    ) -> dict[str, Any]:
        fields: list[str] = []
        values: list[Any] = []
        if name is not None:
            fields.append("name = ?")
            values.append(name.strip())
        if description is not None:
            fields.append("description = ?")
            values.append(description.strip() or None)
        if status is not None:
            fields.append("status = ?")
            values.append(status.strip())
        if not fields:
            return self.get_prod_solution(solution_id)
        fields.append("updated_at = ?")
        values.append(datetime.now(timezone.utc).isoformat())
        values.append(solution_id)
        with self._connection() as conn:
            cursor = conn.execute(
                f"UPDATE prod_solution SET {', '.join(fields)} WHERE id = ?",
                values,
            )
            conn.commit()
        if cursor.rowcount == 0:
            raise KeyError(solution_id)
        return self.get_prod_solution(solution_id)

    def delete_prod_solution(self, solution_id: str) -> None:
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "DELETE FROM prod_solution_agent_binding_item WHERE prod_solution_id = ?",
                (solution_id,),
            )
            conn.execute(
                "DELETE FROM prod_solution_dag WHERE prod_solution_id = ?",
                (solution_id,),
            )
            cursor = conn.execute(
                "DELETE FROM prod_solution WHERE id = ?",
                (solution_id,),
            )
            conn.commit()
        if cursor.rowcount == 0:
            raise KeyError(solution_id)

    def get_current_dag(self, solution_id: str) -> dict[str, Any]:
        solution = self.get_prod_solution(solution_id)
        current_version = int(solution["current_dag_version"])
        return self.get_dag_version(solution_id, current_version)

    def save_dag(
        self,
        solution_id: str,
        *,
        base_version: int,
        document: DagDocument,
        message: str | None,
        user_id: str,
    ) -> dict[str, Any]:
        """工作区自动保存：如果最新版本是 workspace 类型则原地更新，否则新建 workspace 版本。"""
        self._validate_document(document)
        now = datetime.now(timezone.utc).isoformat()
        nodes_json = json.dumps(document.steps, ensure_ascii=False)
        edges_json = json.dumps([], ensure_ascii=False)
        viewport_json = json.dumps(document.viewport, ensure_ascii=False)
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT current_dag_version FROM prod_solution WHERE id = ?",
                (solution_id,),
            ).fetchone()
            if row is None:
                conn.commit()
                raise KeyError(solution_id)
            current_version = int(row[0])
            # 检查最新版本是否为 workspace 类型 → 原地更新
            latest = conn.execute(
                "SELECT version, change_type FROM prod_solution_dag "
                "WHERE prod_solution_id = ? AND version = ?",
                (solution_id, current_version),
            ).fetchone()
            if latest is not None and str(latest[1]) == "workspace":
                conn.execute(
                    """
                    UPDATE prod_solution_dag
                    SET nodes_json = ?, edges_json = ?, viewport_json = ?,
                        change_message = ?, created_by = ?, created_at = ?
                    WHERE prod_solution_id = ? AND version = ?
                    """,
                    (nodes_json, edges_json, viewport_json, message, user_id, now,
                     solution_id, current_version),
                )
                conn.execute(
                    "UPDATE prod_solution SET updated_at = ? WHERE id = ?",
                    (now, solution_id),
                )
                conn.commit()
                return self.get_dag_version(solution_id, current_version)
            # 否则新建 workspace 版本
            next_version = current_version + 1
            conn.execute(
                """
                INSERT INTO prod_solution_dag (
                    prod_solution_id, version, nodes_json, edges_json, viewport_json,
                    change_message, change_type, rollback_from_version, is_published, created_by, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'workspace', NULL, 0, ?, ?)
                """,
                (solution_id, next_version, nodes_json, edges_json, viewport_json,
                 message, user_id, now),
            )
            conn.execute(
                "UPDATE prod_solution SET current_dag_version = ?, updated_at = ? WHERE id = ?",
                (next_version, now, solution_id),
            )
            conn.commit()
        return self.get_dag_version(solution_id, next_version)

    def publish_dag(
        self,
        solution_id: str,
        *,
        document: DagDocument | None = None,
        version: int | None = None,
        message: str | None,
        user_id: str,
    ) -> dict[str, Any]:
        """发布版本。传 document 时直接用其内容；否则从 version（或当前版本）复制。"""
        if document is not None:
            self._validate_document(document)
        now = datetime.now(timezone.utc).isoformat()
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            # 确定内容来源
            if document is not None:
                nodes_json = json.dumps(document.steps, ensure_ascii=False)
                edges_json = json.dumps([], ensure_ascii=False)
                viewport_json = json.dumps(document.viewport, ensure_ascii=False)
            else:
                target_version = version
                if target_version is None:
                    row = conn.execute(
                        "SELECT current_dag_version FROM prod_solution WHERE id = ?",
                        (solution_id,),
                    ).fetchone()
                    if row is None:
                        conn.commit()
                        raise KeyError(solution_id)
                    target_version = int(row[0])
                source = conn.execute(
                    "SELECT nodes_json, edges_json, viewport_json FROM prod_solution_dag "
                    "WHERE prod_solution_id = ? AND version = ?",
                    (solution_id, target_version),
                ).fetchone()
                if source is None:
                    conn.commit()
                    raise KeyError(f"{solution_id}:{target_version}")
                nodes_json, edges_json, viewport_json = str(source[0]), str(source[1]), str(source[2])
            current_row = conn.execute(
                "SELECT current_dag_version FROM prod_solution WHERE id = ?",
                (solution_id,),
            ).fetchone()
            if current_row is None:
                conn.commit()
                raise KeyError(solution_id)
            next_version = int(current_row[0]) + 1
            conn.execute(
                "UPDATE prod_solution_dag SET is_published = 0 WHERE prod_solution_id = ?",
                (solution_id,),
            )
            conn.execute(
                """
                INSERT INTO prod_solution_dag (
                    prod_solution_id, version, nodes_json, edges_json, viewport_json,
                    change_message, change_type, rollback_from_version, is_published, created_by, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'publish', NULL, 1, ?, ?)
                """,
                (solution_id, next_version, nodes_json, edges_json, viewport_json,
                 message or "发布", user_id, now),
            )
            conn.execute(
                "UPDATE prod_solution SET current_dag_version = ?, updated_at = ?, status = 'published' WHERE id = ?",
                (next_version, now, solution_id),
            )
            conn.commit()
        return self.get_dag_version(solution_id, next_version)

    def validate_dag(self, document: DagDocument) -> dict[str, Any]:
        errors = self._collect_validation_errors(document)
        return {"ok": not errors, "errors": errors}

    def list_versions(self, solution_id: str) -> list[dict[str, Any]]:
        self.get_prod_solution(solution_id)
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT version, created_at, created_by, change_message, change_type, rollback_from_version, is_published
                FROM prod_solution_dag
                WHERE prod_solution_id = ?
                ORDER BY version DESC
                """,
                (solution_id,),
            ).fetchall()
        return [
            {
                "version": int(row[0]),
                "created_at": str(row[1]),
                "created_by": str(row[2]),
                "message": str(row[3]) if row[3] is not None else None,
                "change_type": str(row[4]),
                "rollback_from_version": int(row[5]) if row[5] is not None else None,
                "is_published": bool(row[6]),
            }
            for row in rows
        ]

    def delete_dag_version(self, solution_id: str, version: int) -> None:
        solution = self.get_prod_solution(solution_id)
        if int(solution["current_dag_version"]) == version:
            raise ValueError("不能删除当前版本")
        with self._connection() as conn:
            cursor = conn.execute(
                "DELETE FROM prod_solution_dag WHERE prod_solution_id = ? AND version = ?",
                (solution_id, version),
            )
            if cursor.rowcount == 0:
                raise KeyError(f"{solution_id}:{version}")
            conn.commit()

    def get_dag_version(self, solution_id: str, version: int) -> dict[str, Any]:
        self.get_prod_solution(solution_id)
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT version, nodes_json, edges_json, viewport_json, created_at, created_by,
                       change_message, change_type, rollback_from_version, is_published
                FROM prod_solution_dag
                WHERE prod_solution_id = ? AND version = ?
                """,
                (solution_id, version),
            ).fetchone()
        if row is None:
            raise KeyError(f"{solution_id}:{version}")
        return {
            "solution_id": solution_id,
            "version": int(row[0]),
            "steps": json.loads(str(row[1])),
            "viewport": json.loads(str(row[3])) if row[3] else None,
            "created_at": str(row[4]),
            "created_by": str(row[5]),
            "message": str(row[6]) if row[6] is not None else None,
            "change_type": str(row[7]),
            "rollback_from_version": int(row[8]) if row[8] is not None else None,
            "is_published": bool(row[9]),
        }

    def rollback(
        self,
        solution_id: str,
        *,
        from_version: int,
        message: str | None,
        user_id: str,
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            source = conn.execute(
                """
                SELECT nodes_json, edges_json, viewport_json
                FROM prod_solution_dag
                WHERE prod_solution_id = ? AND version = ?
                """,
                (solution_id, from_version),
            ).fetchone()
            if source is None:
                conn.commit()
                raise KeyError(f"{solution_id}:{from_version}")
            row = conn.execute(
                "SELECT current_dag_version FROM prod_solution WHERE id = ?",
                (solution_id,),
            ).fetchone()
            if row is None:
                conn.commit()
                raise KeyError(solution_id)
            current_version = int(row[0])
            next_version = current_version + 1
            conn.execute(
                """
                INSERT INTO prod_solution_dag (
                    prod_solution_id, version, nodes_json, edges_json, viewport_json,
                    change_message, change_type, rollback_from_version, is_published, created_by, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'rollback', ?, 0, ?, ?)
                """,
                (
                    solution_id,
                    next_version,
                    str(source[0]),
                    str(source[1]),
                    str(source[2]),
                    message or f"回滚自版本 {from_version}",
                    from_version,
                    user_id,
                    now,
                ),
            )
            conn.execute(
                "UPDATE prod_solution SET current_dag_version = ?, updated_at = ? WHERE id = ?",
                (next_version, now, solution_id),
            )
            conn.commit()
        return self.get_dag_version(solution_id, next_version)

    def update_session_id(self, solution_id: str, session_id: str) -> None:
        with self._connection() as conn:
            cursor = conn.execute(
                "UPDATE prod_solution SET session_id = ?, updated_at = ? WHERE id = ?",
                (session_id, datetime.now(timezone.utc).isoformat(), solution_id),
            )
            if cursor.rowcount == 0:
                raise KeyError(solution_id)
            conn.commit()

    def list_agent_bindings(self, solution_id: str) -> list[dict[str, Any]]:
        self.get_prod_solution(solution_id)
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT prod_solution_id, prod_agent_id, created_at, updated_at
                FROM prod_solution_agent_binding_item
                WHERE prod_solution_id = ?
                ORDER BY created_at ASC
                """,
                (solution_id,),
            ).fetchall()
        return [
            {
                "solution_id": str(row[0]),
                "prod_agent_id": str(row[1]),
                "created_at": str(row[2]),
                "updated_at": str(row[3]),
            }
            for row in rows
        ]

    def add_agent_binding(self, solution_id: str, prod_agent_id: str) -> dict[str, Any]:
        self.get_prod_solution(solution_id)
        now = datetime.now(timezone.utc).isoformat()
        with self._connection() as conn:
            agent_row = conn.execute(
                "SELECT 1 FROM agent_biz_role WHERE id = ?",
                (prod_agent_id,),
            ).fetchone()
            if agent_row is None:
                raise KeyError(f"prod_agent not found: {prod_agent_id}")
            conn.execute(
                """
                INSERT OR IGNORE INTO prod_solution_agent_binding_item
                (prod_solution_id, prod_agent_id, created_at, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                (solution_id, prod_agent_id, now, now),
            )
            conn.commit()
        return {
            "solution_id": solution_id,
            "prod_agent_id": prod_agent_id,
            "created_at": now,
            "updated_at": now,
        }

    def remove_agent_binding(self, solution_id: str, prod_agent_id: str) -> None:
        self.get_prod_solution(solution_id)
        with self._connection() as conn:
            conn.execute(
                "DELETE FROM prod_solution_agent_binding_item WHERE prod_solution_id = ? AND prod_agent_id = ?",
                (solution_id, prod_agent_id),
            )
            conn.commit()

    def _row_to_prod_solution(self, row: sqlite3.Row | tuple[Any, ...]) -> dict[str, Any]:
        return {
            "id": str(row[0]),
            "name": str(row[1]),
            "description": str(row[2]) if row[2] is not None else None,
            "status": str(row[3]),
            "current_dag_version": int(row[4]),
            "created_by": str(row[5]),
            "created_at": str(row[6]),
            "updated_at": str(row[7]),
            "session_id": str(row[8]) if len(row) > 8 and row[8] is not None else None,
            "ai_assist": bool(row[9]) if len(row) > 9 else False,
        }

    def _validate_document(self, document: DagDocument) -> None:
        errors = self._collect_validation_errors(document)
        if errors:
            raise ValueError(json.dumps(errors, ensure_ascii=False))

    def _collect_validation_errors(self, document: DagDocument) -> list[dict[str, str]]:
        errors: list[dict[str, str]] = []
        step_ids = [str(step.get("id", "")) for step in document.steps]
        if not step_ids:
            errors.append({"code": "empty_steps", "message": "步骤列表不能为空"})
            return errors

        id_set = set(step_ids)
        if len(id_set) != len(step_ids):
            errors.append({"code": "duplicate_id", "message": "存在重复的步骤 ID"})

        for step in document.steps:
            step_type = str(step.get("type", ""))
            if step_type not in {"start", "end", "task", "parallel", "join", "if", "while"}:
                errors.append({"code": "invalid_type", "message": f"未知步骤类型: {step_type}"})
            # 检查 next 引用
            for ref_id in step.get("next", []):
                if str(ref_id) not in id_set:
                    errors.append({"code": "ref_missing", "message": f"步骤 {step.get('id')} 的 next 引用了不存在的 ID: {ref_id}"})

        return errors
