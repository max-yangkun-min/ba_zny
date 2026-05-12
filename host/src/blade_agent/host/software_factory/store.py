"""SQLite-backed store for software factory homepage."""

from __future__ import annotations

from contextlib import contextmanager
import os
import sqlite3
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path


@dataclass(frozen=True, slots=True)
class ModuleBlueprint:
    key: str
    name: str
    required: bool
    order_index: int


MODULE_BLUEPRINTS: tuple[ModuleBlueprint, ...] = (
    ModuleBlueprint(key="requirements_discussion", name="需求讨论模块", required=True, order_index=1),
    ModuleBlueprint(key="ui_design", name="UI设计模块", required=False, order_index=2),
    ModuleBlueprint(key="technical_design", name="技术设计模块", required=False, order_index=3),
    ModuleBlueprint(key="work_split", name="分工模块", required=False, order_index=4),
    ModuleBlueprint(key="coding", name="Coding模块", required=True, order_index=5),
)


@dataclass(frozen=True, slots=True)
class SoftwareFactoryModule:
    module_key: str
    module_name: str
    required: bool
    enabled: bool
    order_index: int
    session_id: str | None
    started_at: str | None
    first_output_at: str | None


@dataclass(frozen=True, slots=True)
class SoftwareFactorySoftware:
    id: int
    user_id: str
    name: str
    description: str
    created_at: str
    updated_at: str
    modules: list[SoftwareFactoryModule]


@dataclass(frozen=True, slots=True)
class SoftwareFactorySharedFile:
    id: int
    software_id: int
    module_key: str
    module_name: str
    session_id: str
    file_path: str
    file_name: str
    created_at: str
    updated_at: str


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

    def ensure_factory_share_dir(self, software_id: int) -> Path:
        share_dir = self.factory_share_dir(software_id)
        share_dir.mkdir(parents=True, exist_ok=True)
        return share_dir

    def ensure_session_share_link(self, software_id: int, session_workspace: Path) -> Path:
        share_dir = self.ensure_factory_share_dir(software_id).resolve()
        session_workspace = session_workspace.resolve()
        session_workspace.mkdir(parents=True, exist_ok=True)
        session_share = session_workspace / ".share"

        if session_share.exists() or session_share.is_symlink():
            if session_share.is_symlink():
                current_target = session_share.resolve()
                if current_target == share_dir:
                    return session_share
                session_share.unlink()
            elif session_share.is_dir():
                if any(session_share.iterdir()):
                    raise ValueError("session_share_dir_not_empty")
                session_share.rmdir()
            else:
                raise ValueError("session_share_path_conflict")

        rel_target = Path(os.path.relpath(share_dir, start=session_workspace))
        session_share.symlink_to(rel_target)
        return session_share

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
                created_at    TEXT NOT NULL,
                updated_at    TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS software_factory_module (
                software_id   INTEGER NOT NULL,
                module_key    TEXT NOT NULL,
                module_name   TEXT NOT NULL,
                required      INTEGER NOT NULL DEFAULT 0,
                enabled       INTEGER NOT NULL DEFAULT 1,
                order_index   INTEGER NOT NULL DEFAULT 0,
                session_id    TEXT,
                started_at    TEXT,
                first_output_at TEXT,
                PRIMARY KEY (software_id, module_key),
                FOREIGN KEY (software_id) REFERENCES software_factory_software(id) ON DELETE CASCADE
            )
            """
        )
        columns = {
            row[1]
            for row in conn.execute("PRAGMA table_info(software_factory_module)").fetchall()
        }
        if "started_at" not in columns:
            conn.execute("ALTER TABLE software_factory_module ADD COLUMN started_at TEXT")
        if "first_output_at" not in columns:
            conn.execute("ALTER TABLE software_factory_module ADD COLUMN first_output_at TEXT")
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
        conn.commit()

    def list_for_user(self, user_id: str) -> list[SoftwareFactorySoftware]:
        with self._connection() as conn:
            software_rows = conn.execute(
                """
                SELECT id, user_id, name, description, created_at, updated_at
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
                SELECT id, user_id, name, description, created_at, updated_at
                FROM software_factory_software
                WHERE id = ? AND user_id = ?
                """,
                (software_id, user_id),
            ).fetchone()
        if row is None:
            return None
        return self._build_software_from_row(row)

    def create(
        self,
        *,
        user_id: str,
        name: str,
        description: str,
        enable_ui_design: bool,
        enable_technical_design: bool,
        enable_work_split: bool,
    ) -> SoftwareFactorySoftware:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                cursor = conn.execute(
                    """
                    INSERT INTO software_factory_software (
                        user_id, name, description, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?)
                    """,
                    (user_id, name, description, now, now),
                )
                software_id = int(cursor.lastrowid)
                module_flags = {
                    "ui_design": enable_ui_design,
                    "technical_design": enable_technical_design,
                    "work_split": enable_work_split,
                }
                for blueprint in MODULE_BLUEPRINTS:
                    enabled = blueprint.required or module_flags.get(blueprint.key, True)
                    conn.execute(
                        """
                        INSERT INTO software_factory_module (
                            software_id, module_key, module_name, required, enabled, order_index, session_id, started_at, first_output_at
                        ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
                        """,
                        (
                            software_id,
                            blueprint.key,
                            blueprint.name,
                            1 if blueprint.required else 0,
                            1 if enabled else 0,
                            blueprint.order_index,
                        ),
                    )
                conn.commit()
                row = conn.execute(
                    """
                    SELECT id, user_id, name, description, created_at, updated_at
                    FROM software_factory_software
                    WHERE id = ? AND user_id = ?
                    """,
                    (software_id, user_id),
                ).fetchone()
        if row is None:
            raise RuntimeError("software creation failed")
        return self._build_software_from_row(row)

    def bind_module_session(
        self,
        software_id: int,
        *,
        user_id: str,
        module_key: str,
        session_id: str,
    ) -> SoftwareFactorySoftware | None:
        with self._lock:
            with self._connection() as conn:
                owner = conn.execute(
                    "SELECT 1 FROM software_factory_software WHERE id = ? AND user_id = ?",
                    (software_id, user_id),
                ).fetchone()
                if owner is None:
                    return None
                cursor = conn.execute(
                    """
                    UPDATE software_factory_module
                    SET session_id = ?, started_at = COALESCE(started_at, ?)
                    WHERE software_id = ? AND module_key = ?
                    """,
                    (session_id, datetime.now(timezone.utc).isoformat(), software_id, module_key),
                )
                if cursor.rowcount <= 0:
                    return None
                conn.execute(
                    """
                    UPDATE software_factory_software
                    SET updated_at = ?
                    WHERE id = ? AND user_id = ?
                    """,
                    (datetime.now(timezone.utc).isoformat(), software_id, user_id),
                )
                conn.commit()
        return self.get_for_user(software_id, user_id=user_id)

    def mark_first_output_by_session(self, session_id: str) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            with self._connection() as conn:
                conn.execute(
                    """
                    UPDATE software_factory_module
                    SET first_output_at = COALESCE(first_output_at, ?)
                    WHERE session_id = ?
                    """,
                    (now, session_id),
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
                    SELECT module_name, session_id
                    FROM software_factory_module
                    WHERE software_id = ? AND module_key = ?
                    """,
                    (software_id, module_key),
                ).fetchone()
                if module_row is None:
                    raise ValueError("module_not_found")
                module_name = str(module_row[0])
                bound_session_id = str(module_row[1]) if module_row[1] else ""
                if not bound_session_id:
                    raise ValueError("module_session_not_bound")
                if bound_session_id != session_id:
                    raise ValueError("module_session_mismatch")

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

    def _build_software_from_row(self, row: tuple[object, ...]) -> SoftwareFactorySoftware:
        software_id = int(row[0])
        with self._connection() as conn:
            module_rows = conn.execute(
                """
                SELECT module_key, module_name, required, enabled, order_index, session_id
                     , started_at, first_output_at
                FROM software_factory_module
                WHERE software_id = ?
                ORDER BY order_index ASC, module_key ASC
                """,
                (software_id,),
            ).fetchall()
        modules = [
            SoftwareFactoryModule(
                module_key=str(module_row[0]),
                module_name=str(module_row[1]),
                required=bool(module_row[2]),
                enabled=bool(module_row[3]),
                order_index=int(module_row[4]),
                session_id=str(module_row[5]) if module_row[5] else None,
                started_at=str(module_row[6]) if module_row[6] else None,
                first_output_at=str(module_row[7]) if module_row[7] else None,
            )
            for module_row in module_rows
        ]
        return SoftwareFactorySoftware(
            id=software_id,
            user_id=str(row[1]),
            name=str(row[2]),
            description=str(row[3]),
            created_at=str(row[4]),
            updated_at=str(row[5]),
            modules=modules,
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
