"""SQLite-backed store for software factory homepage."""

from __future__ import annotations

from contextlib import contextmanager
import sqlite3
import threading
from datetime import datetime, timezone
import json
from pathlib import Path

from .models import (
    MODULE_BLUEPRINTS,
    SoftwareFactorySharedFile,
    SoftwareFactorySoftware,
    SoftwareFactoryTopic,
    SoftwareFactoryTopicModule,
    _OUTPUT_STATUSES,
    _VALID_TRANSITIONS,
    get_current_module_status,
    get_current_round,
)


class SoftwareFactoryStore:
    """SQLite-backed software factory store."""

    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
        self._db_path = db_path
        self._external_conn = conn
        self._lock = threading.RLock()
        with self._connection() as active_conn:
            self._ensure_schema(active_conn)

    @property
    def workspace_root(self) -> Path:
        return self._db_path.parent.resolve()

    def factory_root_dir(self, software_id: int) -> Path:
        return self.workspace_root / "vibe_coding_factory" / str(software_id)

    def factory_share_dir(self, software_id: int) -> Path:
        return self.factory_root_dir(software_id) / ".share"

    def factory_workspace_dir(self, software_id: int) -> Path:
        return self.factory_root_dir(software_id) / "workspace"

    def ensure_factory_share_dir(self, software_id: int) -> Path:
        share_dir = self.factory_share_dir(software_id)
        share_dir.mkdir(parents=True, exist_ok=True)
        return share_dir

    def ensure_factory_workspace_dir(self, software_id: int) -> Path:
        workspace_dir = self.factory_workspace_dir(software_id)
        workspace_dir.mkdir(parents=True, exist_ok=True)
        return workspace_dir

    def sync_share_to_session(self, software_id: int, session_workspace: Path) -> Path:
        """将 factory share 目录的内容复制到 session workspace/.share。"""
        import shutil
        share_dir = self.ensure_factory_share_dir(software_id)
        session_workspace = Path(session_workspace).resolve()
        session_share = session_workspace / ".share"
        session_share.mkdir(parents=True, exist_ok=True)
        # 从 factory share 复制到 session workspace/.share
        for src_item in share_dir.rglob("*"):
            rel = src_item.relative_to(share_dir)
            dst = session_share / rel
            if src_item.is_dir():
                dst.mkdir(parents=True, exist_ok=True)
            elif src_item.is_file():
                dst.parent.mkdir(parents=True, exist_ok=True)
                if not dst.exists() or src_item.stat().st_mtime > dst.stat().st_mtime:
                    shutil.copy2(src_item, dst)
        return session_share

    def ensure_session_share_link(self, software_id: int, session_workspace: Path) -> Path:
        """兼容旧调用方：当前语义改为同步复制 share 内容到 session。"""
        return self.sync_share_to_session(software_id, session_workspace)

    def sync_share_from_session(self, software_id: int, session_workspace: Path) -> None:
        """将 session workspace/.share 的内容同步回 factory share 目录。"""
        import shutil
        share_dir = self.ensure_factory_share_dir(software_id)
        session_workspace = Path(session_workspace).resolve()
        session_share = session_workspace / ".share"
        if not session_share.is_dir():
            return
        for src_item in session_share.rglob("*"):
            rel = src_item.relative_to(session_share)
            dst = share_dir / rel
            if src_item.is_dir():
                dst.mkdir(parents=True, exist_ok=True)
            elif src_item.is_file():
                dst.parent.mkdir(parents=True, exist_ok=True)
                if not dst.exists() or src_item.stat().st_mtime > dst.stat().st_mtime:
                    shutil.copy2(src_item, dst)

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
            CREATE TABLE IF NOT EXISTS software_factory_software (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id       TEXT NOT NULL,
                name          TEXT NOT NULL,
                description   TEXT NOT NULL DEFAULT '',
                issue_session_id TEXT,
                created_at    TEXT NOT NULL,
                updated_at    TEXT NOT NULL
            )
            """
        )
        software_columns = {
            row[1]
            for row in conn.execute("PRAGMA table_info(software_factory_software)").fetchall()
        }
        if "issue_session_id" not in software_columns:
            conn.execute("ALTER TABLE software_factory_software ADD COLUMN issue_session_id TEXT")
        conn.execute("DROP TABLE IF EXISTS software_factory_module")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_software_factory_software_user_created "
            "ON software_factory_software(user_id, created_at DESC)"
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS software_factory_shared_file (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                software_id INTEGER NOT NULL,
                module_key  TEXT NOT NULL,
                module_name TEXT NOT NULL,
                session_id  TEXT NOT NULL,
                file_path   TEXT NOT NULL,
                file_name   TEXT NOT NULL,
                created_at  TEXT NOT NULL,
                updated_at  TEXT NOT NULL,
                FOREIGN KEY (software_id) REFERENCES software_factory_software(id) ON DELETE CASCADE
            )
            """
        )
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_software_factory_shared_unique "
            "ON software_factory_shared_file(software_id, module_key, file_path)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_software_factory_shared_updated "
            "ON software_factory_shared_file(software_id, updated_at DESC)"
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS software_factory_topic (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                software_id INTEGER NOT NULL,
                topic_key   TEXT NOT NULL,
                title       TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                order_index INTEGER NOT NULL DEFAULT 0,
                created_at  TEXT NOT NULL,
                updated_at  TEXT NOT NULL,
                FOREIGN KEY (software_id) REFERENCES software_factory_software(id) ON DELETE CASCADE
            )
            """
        )
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_software_factory_topic_unique "
            "ON software_factory_topic(software_id, topic_key)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_software_factory_topic_order "
            "ON software_factory_topic(software_id, order_index ASC, id ASC)"
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS software_factory_topic_module (
                software_id   INTEGER NOT NULL,
                topic_key     TEXT NOT NULL,
                module_key    TEXT NOT NULL,
                module_name   TEXT NOT NULL,
                required      INTEGER NOT NULL DEFAULT 0,
                enabled       INTEGER NOT NULL DEFAULT 1,
                order_index   INTEGER NOT NULL DEFAULT 0,
                session_id    TEXT,
                assignee_name TEXT,
                assignee_type TEXT,
                timeline_json TEXT NOT NULL DEFAULT '[]',
                created_at    TEXT NOT NULL,
                updated_at    TEXT NOT NULL,
                PRIMARY KEY (software_id, topic_key, module_key),
                FOREIGN KEY (software_id, topic_key)
                    REFERENCES software_factory_topic(software_id, topic_key)
                    ON DELETE CASCADE
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_software_factory_topic_module_order "
            "ON software_factory_topic_module(software_id, topic_key, order_index ASC)"
        )
        topic_module_columns = {
            row[1]
            for row in conn.execute("PRAGMA table_info(software_factory_topic_module)").fetchall()
        }
        if "assignee_name" not in topic_module_columns:
            conn.execute("ALTER TABLE software_factory_topic_module ADD COLUMN assignee_name TEXT")
        if "assignee_type" not in topic_module_columns:
            conn.execute("ALTER TABLE software_factory_topic_module ADD COLUMN assignee_type TEXT")
        # 迁移：添加 sub_key / label / opt 列并更新 PK
        if "sub_key" not in topic_module_columns:
            conn.execute(
                """
                CREATE TABLE software_factory_topic_module_new (
                    software_id   INTEGER NOT NULL,
                    topic_key     TEXT NOT NULL,
                    module_key    TEXT NOT NULL,
                    module_name   TEXT NOT NULL,
                    required      INTEGER NOT NULL DEFAULT 0,
                    enabled       INTEGER NOT NULL DEFAULT 1,
                    order_index   INTEGER NOT NULL DEFAULT 0,
                    session_id    TEXT,
                    sub_key       TEXT NOT NULL DEFAULT 'default',
                    label         TEXT NOT NULL DEFAULT '',
                    opt           TEXT NOT NULL DEFAULT '{}',
                    assignee_name TEXT,
                    assignee_type TEXT,
                    timeline_json TEXT NOT NULL DEFAULT '[]',
                    created_at    TEXT NOT NULL,
                    updated_at    TEXT NOT NULL,
                    PRIMARY KEY (software_id, topic_key, module_key, sub_key),
                    FOREIGN KEY (software_id, topic_key)
                        REFERENCES software_factory_topic(software_id, topic_key)
                        ON DELETE CASCADE
                )
                """
            )
            conn.execute(
                """
                INSERT INTO software_factory_topic_module_new
                    (software_id, topic_key, module_key, module_name, required, enabled,
                     order_index, session_id, sub_key, label, opt, assignee_name, assignee_type,
                     timeline_json, created_at, updated_at)
                SELECT software_id, topic_key, module_key, module_name, required, enabled,
                       order_index, session_id, 'default', '', '{}', assignee_name, assignee_type,
                       timeline_json, created_at, updated_at
                FROM software_factory_topic_module
                """
            )
            conn.execute("DROP TABLE software_factory_topic_module")
            conn.execute("ALTER TABLE software_factory_topic_module_new RENAME TO software_factory_topic_module")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_software_factory_topic_module_order "
                "ON software_factory_topic_module(software_id, topic_key, order_index ASC)"
            )
        topic_columns = {
            row[1]
            for row in conn.execute("PRAGMA table_info(software_factory_topic)").fetchall()
        }
        if "description" not in topic_columns:
            conn.execute("ALTER TABLE software_factory_topic ADD COLUMN description TEXT NOT NULL DEFAULT ''")
        # 修正旧数据中的模块名称
        for bp in MODULE_BLUEPRINTS:
            conn.execute(
                "UPDATE software_factory_topic_module SET module_name = ? WHERE module_key = ? AND module_name != ?",
                (bp.name, bp.key, bp.name),
            )
        conn.commit()

    def list_for_user(self, user_id: str) -> list[SoftwareFactorySoftware]:
        with self._connection() as conn:
            software_rows = conn.execute(
                """
                SELECT id, user_id, name, description, issue_session_id, created_at, updated_at
                FROM software_factory_software
                WHERE user_id = ?
                ORDER BY created_at DESC, id DESC
                """,
                (user_id,),
            ).fetchall()
        return [self._build_software_from_row(row) for row in software_rows]

    def get_for_user(self, software_id: int, *, user_id: str) -> SoftwareFactorySoftware | None:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT id, user_id, name, description, issue_session_id, created_at, updated_at
                FROM software_factory_software
                WHERE id = ? AND user_id = ?
                """,
                (software_id, user_id),
            ).fetchone()
        if row is None:
            return None
        return self._build_software_from_row(row)

    def update_for_user(
        self, software_id: int, *, user_id: str, name: str | None = None, description: str | None = None,
    ) -> bool:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                sets: list[str] = ["updated_at = ?"]
                params: list[object] = [now]
                if name is not None:
                    sets.append("name = ?")
                    params.append(name)
                if description is not None:
                    sets.append("description = ?")
                    params.append(description)
                params.extend([software_id, user_id])
                cursor = conn.execute(
                    f"UPDATE software_factory_software SET {', '.join(sets)} WHERE id = ? AND user_id = ?",
                    params,
                )
                conn.commit()
        return cursor.rowcount > 0

    def delete_for_user(self, software_id: int, *, user_id: str) -> bool:
        with self._lock:
            with self._connection() as conn:
                cursor = conn.execute(
                    "DELETE FROM software_factory_software WHERE id = ? AND user_id = ?",
                    (software_id, user_id),
                )
                deleted = cursor.rowcount > 0
                conn.commit()
        return deleted

    def create(
        self,
        *,
        user_id: str,
        name: str,
        description: str,
    ) -> SoftwareFactorySoftware:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                cursor = conn.execute(
                    """
                    INSERT INTO software_factory_software (
                        user_id, name, description, issue_session_id, created_at, updated_at
                    ) VALUES (?, ?, ?, NULL, ?, ?)
                    """,
                    (user_id, name, description, now, now),
                )
                software_id = int(cursor.lastrowid)
                conn.commit()
                row = conn.execute(
                    """
                    SELECT id, user_id, name, description, issue_session_id, created_at, updated_at
                    FROM software_factory_software
                    WHERE id = ? AND user_id = ?
                    """,
                    (software_id, user_id),
                ).fetchone()
        if row is None:
            raise RuntimeError("software creation failed")
        return self._build_software_from_row(row)

    def bind_issue_session(
        self,
        software_id: int,
        *,
        user_id: str,
        session_id: str,
    ) -> SoftwareFactorySoftware | None:
        with self._lock:
            with self._connection() as conn:
                cursor = conn.execute(
                    """
                    UPDATE software_factory_software
                    SET issue_session_id = ?, updated_at = ?
                    WHERE id = ? AND user_id = ?
                    """,
                    (session_id, datetime.now(timezone.utc).isoformat(), software_id, user_id),
                )
                if cursor.rowcount <= 0:
                    return None
                conn.commit()
        return self.get_for_user(software_id, user_id=user_id)

    def find_software_id_by_session(self, session_id: str) -> int | None:
        """通过 session_id 反查 software_id（查 topic_module、issue_session）。"""
        with self._connection() as conn:
            row = conn.execute(
                "SELECT software_id FROM software_factory_topic_module WHERE session_id = ? LIMIT 1",
                (session_id,),
            ).fetchone()
            if row:
                return int(row[0])
            row = conn.execute(
                "SELECT id FROM software_factory_software WHERE issue_session_id = ? LIMIT 1",
                (session_id,),
            ).fetchone()
            if row:
                return int(row[0])
        return None

    def mark_output_by_session(self, session_id: str) -> None:
        """产物提交：首次写 first_output，后续写 artifact_submitted。"""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                rows = conn.execute(
                    """
                    SELECT software_id, topic_key, module_key, sub_key, timeline_json
                    FROM software_factory_topic_module
                    WHERE session_id = ?
                    """,
                    (session_id,),
                ).fetchall()
                for row in rows:
                    timeline_json = str(row[4]) if row[4] else "[]"
                    try:
                        events = json.loads(timeline_json)
                        if not isinstance(events, list):
                            events = []
                    except Exception:
                        events = []
                    has_any_output = any(
                        isinstance(e, dict) and str(e.get("status", "")) in _OUTPUT_STATUSES
                        for e in events
                    )
                    current_round = get_current_round(timeline_json)
                    new_status = "artifact_submitted" if has_any_output else "first_output"
                    events.append({"status": new_status, "at": now, "round": current_round})
                    conn.execute(
                        """
                        UPDATE software_factory_topic_module
                        SET timeline_json = ?, updated_at = ?
                        WHERE software_id = ? AND topic_key = ? AND module_key = ? AND sub_key = ?
                        """,
                        (
                            json.dumps(events, ensure_ascii=False),
                            now,
                            int(row[0]), str(row[1]), str(row[2]), str(row[3]),
                        ),
                    )
                conn.commit()

    # 向后兼容别名
    mark_first_output_by_session = mark_output_by_session

    def mark_in_progress_by_session(self, session_id: str) -> None:
        """将 not_started 状态的模块标记为 in_progress。"""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                rows = conn.execute(
                    """
                    SELECT software_id, topic_key, module_key, sub_key, session_id, timeline_json
                    FROM software_factory_topic_module
                    WHERE session_id = ?
                    """,
                    (session_id,),
                ).fetchall()
                for row in rows:
                    timeline_json = str(row[5]) if row[5] else "[]"
                    current = get_current_module_status(timeline_json, str(row[4]))
                    if current != "not_started":
                        continue
                    try:
                        events = json.loads(timeline_json)
                        if not isinstance(events, list):
                            events = []
                    except Exception:
                        events = []
                    events.append({"status": "in_progress", "at": now, "round": 1})
                    conn.execute(
                        """
                        UPDATE software_factory_topic_module
                        SET timeline_json = ?, updated_at = ?
                        WHERE software_id = ? AND topic_key = ? AND module_key = ? AND sub_key = ?
                        """,
                        (json.dumps(events, ensure_ascii=False), now,
                         int(row[0]), str(row[1]), str(row[2]), str(row[3])),
                    )
                conn.commit()

    def update_topic_module_status(
        self,
        software_id: int,
        *,
        user_id: str,
        topic_key: str,
        module_key: str,
        sub_key: str = "default",
        new_status: str,
    ) -> SoftwareFactoryTopicModule | None:
        """带状态机校验的状态转换。"""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                owner = conn.execute(
                    "SELECT 1 FROM software_factory_software WHERE id = ? AND user_id = ?",
                    (software_id, user_id),
                ).fetchone()
                if owner is None:
                    return None
                row = conn.execute(
                    """
                    SELECT session_id, timeline_json
                    FROM software_factory_topic_module
                    WHERE software_id = ? AND topic_key = ? AND module_key = ? AND sub_key = ?
                    """,
                    (software_id, topic_key, module_key, sub_key),
                ).fetchone()
                if row is None:
                    return None
                session_id = str(row[0]) if row[0] else None
                timeline_json = str(row[1]) if row[1] else "[]"
                current = get_current_module_status(timeline_json, session_id)
                if new_status not in _VALID_TRANSITIONS.get(current, set()):
                    raise ValueError(f"invalid_transition:{current}->{new_status}")
                try:
                    events = json.loads(timeline_json)
                    if not isinstance(events, list):
                        events = []
                except Exception:
                    events = []
                current_round = get_current_round(timeline_json)
                next_round = current_round
                if new_status == "in_progress" and current in ("in_review", "completed"):
                    next_round = current_round + 1
                events.append({"status": new_status, "at": now, "round": next_round})
                conn.execute(
                    """
                    UPDATE software_factory_topic_module
                    SET timeline_json = ?, updated_at = ?
                    WHERE software_id = ? AND topic_key = ? AND module_key = ? AND sub_key = ?
                    """,
                    (json.dumps(events, ensure_ascii=False), now,
                     software_id, topic_key, module_key, sub_key),
                )
                conn.execute(
                    "UPDATE software_factory_software SET updated_at = ? WHERE id = ?",
                    (now, software_id),
                )
                updated = conn.execute(
                    """
                    SELECT m.software_id, m.topic_key, t.title, t.description,
                           m.module_key, m.module_name,
                           m.required, m.enabled, m.order_index, m.session_id,
                           m.sub_key, m.label, m.opt,
                           m.assignee_name, m.assignee_type,
                           m.timeline_json, m.created_at, m.updated_at
                    FROM software_factory_topic_module m
                    JOIN software_factory_topic t
                      ON t.software_id = m.software_id AND t.topic_key = m.topic_key
                    WHERE m.software_id = ? AND m.topic_key = ? AND m.module_key = ? AND m.sub_key = ?
                    """,
                    (software_id, topic_key, module_key, sub_key),
                ).fetchone()
                conn.commit()
        if updated is None:
            return None
        return self._topic_module_row_to_record(updated)

    def import_topic_module(
        self,
        software_id: int,
        *,
        topic_key: str,
        module_key: str,
        module_name: str,
        required: bool,
        enabled: bool,
        order_index: int,
        session_id: str | None,
        sub_key: str = "default",
        label: str = "",
        opt: str = "{}",
        assignee_name: str | None = None,
        assignee_type: str | None = None,
        timeline_json: str = "[]",
    ) -> None:
        """导入时直接写入 topic_module 行，保留原始 timeline_json。"""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                conn.execute(
                    """
                    INSERT OR REPLACE INTO software_factory_topic_module (
                        software_id, topic_key, module_key, module_name,
                        required, enabled, order_index, session_id,
                        sub_key, label, opt,
                        assignee_name, assignee_type, timeline_json,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        software_id, topic_key, module_key, module_name,
                        1 if required else 0, 1 if enabled else 0, order_index, session_id,
                        sub_key, label, opt,
                        assignee_name, assignee_type, timeline_json,
                        now, now,
                    ),
                )
                conn.commit()

    def import_shared_file(
        self,
        software_id: int,
        *,
        module_key: str,
        module_name: str,
        session_id: str,
        file_path: str,
        file_name: str,
    ) -> None:
        """导入时直接写入 shared_file 记录。"""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                conn.execute(
                    """
                    INSERT OR REPLACE INTO software_factory_shared_file (
                        software_id, module_key, module_name, session_id,
                        file_path, file_name, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (software_id, module_key, module_name, session_id,
                     file_path, file_name, now, now),
                )
                conn.commit()

    def list_shared_files_for_user(
        self,
        software_id: int,
        *,
        user_id: str,
    ) -> list[SoftwareFactorySharedFile]:
        with self._connection() as conn:
            owner = conn.execute(
                "SELECT 1 FROM software_factory_software WHERE id = ? AND user_id = ?",
                (software_id, user_id),
            ).fetchone()
            if owner is None:
                return []
            rows = conn.execute(
                """
                SELECT id, software_id, module_key, module_name, session_id,
                       file_path, file_name, created_at, updated_at
                FROM software_factory_shared_file
                WHERE software_id = ?
                ORDER BY updated_at DESC, id DESC
                """,
                (software_id,),
            ).fetchall()
        return [self._shared_row_to_record(row) for row in rows]

    def create_or_update_shared_file(
        self,
        software_id: int,
        *,
        user_id: str,
        module_key: str,
        session_id: str,
        file_path: str,
        file_name: str,
    ) -> SoftwareFactorySharedFile:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                owner = conn.execute(
                    "SELECT 1 FROM software_factory_software WHERE id = ? AND user_id = ?",
                    (software_id, user_id),
                ).fetchone()
                if owner is None:
                    raise ValueError("software_not_found")
                module_row = conn.execute(
                    """
                    SELECT module_name
                    FROM software_factory_topic_module
                    WHERE software_id = ? AND module_key = ? AND session_id = ?
                    LIMIT 1
                    """,
                    (software_id, module_key, session_id),
                ).fetchone()
                if module_row is None:
                    raise ValueError("module_not_found")
                module_name = str(module_row[0])

                conn.execute(
                    """
                    INSERT INTO software_factory_shared_file (
                        software_id, module_key, module_name, session_id,
                        file_path, file_name, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(software_id, module_key, file_path)
                    DO UPDATE SET
                        module_name = excluded.module_name,
                        session_id = excluded.session_id,
                        file_name = excluded.file_name,
                        updated_at = excluded.updated_at
                    """,
                    (
                        software_id,
                        module_key,
                        module_name,
                        session_id,
                        file_path,
                        file_name,
                        now,
                        now,
                    ),
                )
                row = conn.execute(
                    """
                    SELECT id, software_id, module_key, module_name, session_id,
                           file_path, file_name, created_at, updated_at
                    FROM software_factory_shared_file
                    WHERE software_id = ? AND module_key = ? AND file_path = ?
                    """,
                    (software_id, module_key, file_path),
                ).fetchone()
                conn.commit()
        if row is None:
            raise RuntimeError("shared_file_upsert_failed")
        return self._shared_row_to_record(row)

    def list_topics_for_user(
        self,
        software_id: int,
        *,
        user_id: str,
    ) -> list[SoftwareFactoryTopic]:
        with self._connection() as conn:
            owner = conn.execute(
                "SELECT 1 FROM software_factory_software WHERE id = ? AND user_id = ?",
                (software_id, user_id),
            ).fetchone()
            if owner is None:
                return []
            rows = conn.execute(
                """
                SELECT id, software_id, topic_key, title, description, order_index, created_at, updated_at
                FROM software_factory_topic
                WHERE software_id = ?
                ORDER BY order_index ASC, id ASC
                """,
                (software_id,),
            ).fetchall()
        return [self._topic_row_to_record(row) for row in rows]

    def replace_topics_for_user(
        self,
        software_id: int,
        *,
        user_id: str,
        topics: list[tuple[str, str, str]],
    ) -> list[SoftwareFactoryTopic]:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                owner = conn.execute(
                    "SELECT 1 FROM software_factory_software WHERE id = ? AND user_id = ?",
                    (software_id, user_id),
                ).fetchone()
                if owner is None:
                    return []
                existing_rows = conn.execute(
                    """
                    SELECT topic_key, title, description
                    FROM software_factory_topic
                    WHERE software_id = ?
                    """,
                    (software_id,),
                ).fetchall()
                existing_by_key: dict[str, tuple[str, str]] = {
                    str(row[0]): (str(row[1]), str(row[2]) if row[2] else "")
                    for row in existing_rows
                }
                existing_keys = set(existing_by_key.keys())
                used_source_keys: set[str] = set()
                move_pairs: list[tuple[str, str]] = []

                # 内容优先对齐：若 key 不存在但 title+description 对齐，则迁移旧 key 的模块数据到新 key。
                for topic_key, title, description in topics:
                    if topic_key in existing_keys:
                        used_source_keys.add(topic_key)
                        continue
                    matched_source: str | None = None
                    for old_key, old_content in existing_by_key.items():
                        if old_key in used_source_keys:
                            continue
                        if old_content == (title, description):
                            matched_source = old_key
                            break
                    if matched_source is not None:
                        used_source_keys.add(matched_source)
                        move_pairs.append((matched_source, topic_key))

                for old_topic_key, new_topic_key in move_pairs:
                    conn.execute(
                        """
                        INSERT INTO software_factory_topic (
                            software_id, topic_key, title, description, order_index, created_at, updated_at
                        )
                        SELECT software_id, ?, title, description, order_index, created_at, updated_at
                        FROM software_factory_topic
                        WHERE software_id = ? AND topic_key = ?
                        ON CONFLICT(software_id, topic_key)
                        DO NOTHING
                        """,
                        (new_topic_key, software_id, old_topic_key),
                    )
                    conn.execute(
                        """
                        INSERT INTO software_factory_topic_module (
                            software_id, topic_key, module_key, module_name,
                            required, enabled, order_index, session_id,
                            sub_key, label, opt,
                            assignee_name, assignee_type, timeline_json,
                            created_at, updated_at
                        )
                        SELECT
                            software_id, ?, module_key, module_name,
                            required, enabled, order_index, session_id,
                            sub_key, label, opt,
                            assignee_name, assignee_type, timeline_json,
                            created_at, updated_at
                        FROM software_factory_topic_module
                        WHERE software_id = ? AND topic_key = ?
                        ON CONFLICT(software_id, topic_key, module_key, sub_key)
                        DO UPDATE SET
                            module_name = excluded.module_name,
                            required = excluded.required,
                            enabled = excluded.enabled,
                            order_index = excluded.order_index,
                            session_id = excluded.session_id,
                            label = excluded.label,
                            opt = excluded.opt,
                            assignee_name = excluded.assignee_name,
                            assignee_type = excluded.assignee_type,
                            timeline_json = excluded.timeline_json,
                            updated_at = excluded.updated_at
                        """,
                        (new_topic_key, software_id, old_topic_key),
                    )
                    conn.execute(
                        "DELETE FROM software_factory_topic_module WHERE software_id = ? AND topic_key = ?",
                        (software_id, old_topic_key),
                    )
                    conn.execute(
                        "DELETE FROM software_factory_topic WHERE software_id = ? AND topic_key = ?",
                        (software_id, old_topic_key),
                    )

                incoming_topic_keys = [topic_key for topic_key, _title, _desc in topics]
                incoming_topic_key_set = set(incoming_topic_keys)
                removed_topic_keys = (existing_keys - incoming_topic_key_set) - {
                    old_topic_key for old_topic_key, _new_topic_key in move_pairs
                }
                if removed_topic_keys:
                    placeholders = ",".join("?" for _ in removed_topic_keys)
                    remove_params: tuple[object, ...] = (software_id, *sorted(removed_topic_keys))
                    conn.execute(
                        f"DELETE FROM software_factory_topic_module "
                        f"WHERE software_id = ? AND topic_key IN ({placeholders})",
                        remove_params,
                    )
                    conn.execute(
                        f"DELETE FROM software_factory_topic "
                        f"WHERE software_id = ? AND topic_key IN ({placeholders})",
                        remove_params,
                    )

                for index, (topic_key, title, description) in enumerate(topics):
                    conn.execute(
                        """
                        INSERT INTO software_factory_topic (
                            software_id, topic_key, title, description, order_index, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(software_id, topic_key)
                        DO UPDATE SET
                            title = excluded.title,
                            description = excluded.description,
                            order_index = excluded.order_index,
                            updated_at = excluded.updated_at
                        """,
                        (software_id, topic_key, title, description, index, now, now),
                    )
                    for blueprint in MODULE_BLUEPRINTS:
                        conn.execute(
                            """
                            INSERT INTO software_factory_topic_module (
                                software_id, topic_key, module_key, module_name,
                                required, enabled, order_index, session_id,
                                sub_key, label, opt,
                                assignee_name, assignee_type, timeline_json,
                                created_at, updated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'default', '', '{}', NULL, NULL, ?, ?, ?)
                            ON CONFLICT(software_id, topic_key, module_key, sub_key)
                            DO NOTHING
                            """,
                            (
                                software_id,
                                topic_key,
                                blueprint.key,
                                blueprint.name,
                                1 if blueprint.required else 0,
                                1,
                                blueprint.order_index,
                                "[]",
                                now,
                                now,
                            ),
                        )
                conn.execute(
                    """
                    UPDATE software_factory_software
                    SET updated_at = ?
                    WHERE id = ? AND user_id = ?
                    """,
                    (now, software_id, user_id),
                )
                rows = conn.execute(
                    """
                    SELECT id, software_id, topic_key, title, description, order_index, created_at, updated_at
                    FROM software_factory_topic
                    WHERE software_id = ?
                    ORDER BY order_index ASC, id ASC
                    """,
                    (software_id,),
                ).fetchall()
                conn.commit()
        return [self._topic_row_to_record(row) for row in rows]

    def list_topic_modules_for_user(
        self,
        software_id: int,
        *,
        user_id: str,
    ) -> list[SoftwareFactoryTopicModule]:
        with self._connection() as conn:
            owner = conn.execute(
                "SELECT 1 FROM software_factory_software WHERE id = ? AND user_id = ?",
                (software_id, user_id),
            ).fetchone()
            if owner is None:
                return []
            rows = conn.execute(
                """
                SELECT m.software_id, m.topic_key, t.title, t.description,
                       m.module_key, m.module_name,
                       m.required, m.enabled, m.order_index, m.session_id,
                       m.sub_key, m.label, m.opt,
                       m.assignee_name, m.assignee_type,
                       m.timeline_json, m.created_at, m.updated_at
                FROM software_factory_topic_module m
                JOIN software_factory_topic t
                  ON t.software_id = m.software_id AND t.topic_key = m.topic_key
                WHERE m.software_id = ?
                ORDER BY t.order_index ASC, m.order_index ASC
                """,
                (software_id,),
            ).fetchall()
        return [self._topic_module_row_to_record(row) for row in rows]

    def bind_topic_module_session(
        self,
        software_id: int,
        *,
        user_id: str,
        topic_key: str,
        module_key: str,
        session_id: str,
        sub_key: str = "default",
        label: str = "",
        opt: str = "{}",
        assignee_name: str | None = None,
        assignee_type: str | None = None,
    ) -> SoftwareFactorySoftware | None:
        now = datetime.now(timezone.utc).isoformat()
        timeline_events = [{"status": "not_started", "at": now, "round": 1}]
        timeline_str = json.dumps(timeline_events, ensure_ascii=False)
        with self._lock:
            with self._connection() as conn:
                owner = conn.execute(
                    "SELECT 1 FROM software_factory_software WHERE id = ? AND user_id = ?",
                    (software_id, user_id),
                ).fetchone()
                if owner is None:
                    return None
                if module_key == "coding" and sub_key != "default":
                    # coding 模块：INSERT 新行（1:N）
                    conn.execute(
                        """
                        INSERT INTO software_factory_topic_module (
                            software_id, topic_key, module_key, module_name,
                            required, enabled, order_index, session_id,
                            sub_key, label, opt,
                            assignee_name, assignee_type, timeline_json,
                            created_at, updated_at
                        ) VALUES (?, ?, 'coding', '代码开发模块', 0, 1, 5, ?,
                                  ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            software_id, topic_key, session_id,
                            sub_key, label, opt,
                            assignee_name, assignee_type, timeline_str,
                            now, now,
                        ),
                    )
                else:
                    # 其他模块：UPDATE 已有行（1:1）
                    row = conn.execute(
                        """
                        SELECT timeline_json
                        FROM software_factory_topic_module
                        WHERE software_id = ? AND topic_key = ? AND module_key = ? AND sub_key = ?
                        """,
                        (software_id, topic_key, module_key, sub_key),
                    ).fetchone()
                    if row is None:
                        return None
                    existing_timeline = str(row[0]) if row[0] else "[]"
                    try:
                        events = json.loads(existing_timeline)
                        if not isinstance(events, list):
                            events = []
                    except Exception:
                        events = []
                    events.append({"status": "in_progress", "at": now, "round": 1})
                    cursor = conn.execute(
                        """
                        UPDATE software_factory_topic_module
                        SET session_id = ?, label = ?, opt = ?,
                            assignee_name = ?, assignee_type = ?,
                            timeline_json = ?, updated_at = ?
                        WHERE software_id = ? AND topic_key = ? AND module_key = ? AND sub_key = ?
                        """,
                        (
                            session_id, label, opt,
                            assignee_name, assignee_type,
                            json.dumps(events, ensure_ascii=False), now,
                            software_id, topic_key, module_key, sub_key,
                        ),
                    )
                    if cursor.rowcount <= 0:
                        return None
                conn.execute(
                    """
                    UPDATE software_factory_software
                    SET updated_at = ?
                    WHERE id = ? AND user_id = ?
                    """,
                    (now, software_id, user_id),
                )
                conn.commit()
        return self.get_for_user(software_id, user_id=user_id)

    def _build_software_from_row(self, row: tuple[object, ...]) -> SoftwareFactorySoftware:
        software_id = int(row[0])
        with self._connection() as conn:
            topic_module_rows = conn.execute(
                """
                SELECT m.software_id, m.topic_key, t.title, t.description,
                       m.module_key, m.module_name,
                       m.required, m.enabled, m.order_index, m.session_id,
                       m.sub_key, m.label, m.opt,
                       m.assignee_name, m.assignee_type,
                       m.timeline_json, m.created_at, m.updated_at
                FROM software_factory_topic_module m
                JOIN software_factory_topic t
                  ON t.software_id = m.software_id AND t.topic_key = m.topic_key
                WHERE m.software_id = ?
                ORDER BY t.order_index ASC, m.order_index ASC
                """,
                (software_id,),
            ).fetchall()
        return SoftwareFactorySoftware(
            id=software_id,
            user_id=str(row[1]),
            name=str(row[2]),
            description=str(row[3]),
            issue_session_id=str(row[4]) if row[4] else None,
            created_at=str(row[5]),
            updated_at=str(row[6]),
            topic_modules=[self._topic_module_row_to_record(r) for r in topic_module_rows],
        )

    def _shared_row_to_record(self, row: tuple[object, ...]) -> SoftwareFactorySharedFile:
        return SoftwareFactorySharedFile(
            id=int(row[0]),
            software_id=int(row[1]),
            module_key=str(row[2]),
            module_name=str(row[3]),
            session_id=str(row[4]),
            file_path=str(row[5]),
            file_name=str(row[6]),
            created_at=str(row[7]),
            updated_at=str(row[8]),
        )

    def _topic_row_to_record(self, row: tuple[object, ...]) -> SoftwareFactoryTopic:
        return SoftwareFactoryTopic(
            id=int(row[0]),
            software_id=int(row[1]),
            topic_key=str(row[2]),
            title=str(row[3]),
            description=str(row[4] or ""),
            order_index=int(row[5]),
            created_at=str(row[6]),
            updated_at=str(row[7]),
        )

    def _topic_module_row_to_record(self, row: tuple[object, ...]) -> SoftwareFactoryTopicModule:
        return SoftwareFactoryTopicModule(
            software_id=int(row[0]),
            topic_key=str(row[1]),
            topic_title=str(row[2]),
            topic_description=str(row[3] or ""),
            module_key=str(row[4]),
            module_name=str(row[5]),
            required=bool(row[6]),
            enabled=bool(row[7]),
            order_index=int(row[8]),
            session_id=str(row[9]) if row[9] else None,
            sub_key=str(row[10]) if row[10] else "default",
            label=str(row[11]) if row[11] else "",
            opt=str(row[12]) if row[12] else "{}",
            assignee_name=str(row[13]) if row[13] else None,
            assignee_type=str(row[14]) if row[14] else None,
            timeline_json=str(row[15]) if row[15] else "[]",
            created_at=str(row[16]),
            updated_at=str(row[17]),
        )
