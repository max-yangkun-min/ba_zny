"""SQLite-backed store for vibe coding session configs."""

from __future__ import annotations

from contextlib import contextmanager
import sqlite3
import threading
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True, slots=True)
class VibeCodingConfig:
    session_id: str
    name: str
    coding_template: str
    test_port: int
    deploy_port: int | None
    deploy_version: str | None
    max_version: str | None
    test_service: str | None
    deploy_service: str | None


@dataclass(frozen=True, slots=True)
class VibeCodingDeployRecord:
    version: str
    release_path: str
    note: str | None
    created_at: str


class VibeCodingConfigStore:
    """SQLite-backed vibe coding config store. Uses the same DB as sessions."""

    _PORT_RANGE_START = 21000
    _PORT_RANGE_END = 23000
    _DEPLOY_PORT_RANGE_START = 23001
    _DEPLOY_PORT_RANGE_END = 25000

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
            CREATE TABLE IF NOT EXISTS vibe_coding_config (
                session_id      TEXT PRIMARY KEY,
                name            TEXT,
                coding_template TEXT,
                test_port       INTEGER,
                deploy_port     INTEGER,
                deploy_version  TEXT,
                max_version     TEXT,
                test_service    TEXT,
                deploy_service  TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS vibe_coding_deploy (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                version TEXT NOT NULL,
                release_path TEXT NOT NULL,
                note TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                UNIQUE(session_id, version),
                FOREIGN KEY(session_id) REFERENCES vibe_coding_config(session_id) ON DELETE CASCADE
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_vibe_coding_deploy_session_id"
            " ON vibe_coding_deploy(session_id)"
        )
        # 兼容旧表：补加 coding_template 列
        cols = {
            row[1]
            for row in conn.execute(
                "PRAGMA table_info(vibe_coding_config)"
            ).fetchall()
        }
        if "coding_template" not in cols:
            conn.execute(
                "ALTER TABLE vibe_coding_config ADD COLUMN coding_template TEXT"
            )
        if "deploy_version" not in cols:
            conn.execute(
                "ALTER TABLE vibe_coding_config ADD COLUMN deploy_version TEXT"
            )
        if "max_version" not in cols:
            conn.execute(
                "ALTER TABLE vibe_coding_config ADD COLUMN max_version TEXT"
            )
        deploy_cols = {
            row[1]
            for row in conn.execute(
                "PRAGMA table_info(vibe_coding_deploy)"
            ).fetchall()
        }
        if "note" not in deploy_cols:
            conn.execute(
                "ALTER TABLE vibe_coding_deploy ADD COLUMN note TEXT"
            )
        conn.commit()

    def create(
        self,
        session_id: str,
        name: str,
        coding_template: str,
        test_port: int | None,
        deploy_port: int | None = None,
        deploy_version: str | None = None,
        max_version: str | None = None,
        test_service: str | None = None,
        deploy_service: str | None = None,
    ) -> VibeCodingConfig:
        """Insert a new config row. Auto-allocates test_port if not given."""
        with self._lock:
            with self._connection() as conn:
                if test_port is None:
                    used_ports: set[int] = set()
                    for row in conn.execute(
                        "SELECT test_port, deploy_port FROM vibe_coding_config"
                    ).fetchall():
                        if row[0] is not None:
                            used_ports.add(int(row[0]))
                        if row[1] is not None:
                            used_ports.add(int(row[1]))
                    allocated: int | None = None
                    for port in range(self._PORT_RANGE_START, self._PORT_RANGE_END + 1):
                        if port not in used_ports:
                            allocated = port
                            break
                    if allocated is None:
                        raise RuntimeError(
                            f"No available port in range "
                            f"{self._PORT_RANGE_START}-{self._PORT_RANGE_END}"
                        )
                    test_port = allocated
                conn.execute(
                    "INSERT INTO vibe_coding_config "
                    "(session_id, name, coding_template, test_port, deploy_port, "
                    "deploy_version, max_version, test_service, deploy_service) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        session_id,
                        name,
                        coding_template,
                        test_port,
                        deploy_port,
                        deploy_version,
                        max_version,
                        test_service,
                        deploy_service,
                    ),
                )
                conn.commit()
        return VibeCodingConfig(
            session_id=session_id,
            name=name,
            coding_template=coding_template,
            test_port=test_port,
            deploy_port=deploy_port,
            deploy_version=deploy_version,
            max_version=max_version,
            test_service=test_service,
            deploy_service=deploy_service,
        )

    def list_for_user(self, user_id: str) -> list[VibeCodingConfig]:
        with self._connection() as conn:
            rows = conn.execute(
                "SELECT vc.session_id, vc.name, vc.coding_template, vc.test_port, vc.deploy_port, "
                "       vc.deploy_version, vc.max_version, vc.test_service, vc.deploy_service "
                "FROM vibe_coding_config vc "
                "JOIN sessions s ON s.id = vc.session_id "
                "WHERE s.user_id=?",
                (user_id,),
            ).fetchall()
        return [self._row_to_config(row) for row in rows]

    def get(self, session_id: str) -> VibeCodingConfig | None:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT session_id, name, coding_template, test_port, deploy_port, "
                "       deploy_version, max_version, test_service, deploy_service "
                "FROM vibe_coding_config WHERE session_id=?",
                (session_id,),
            ).fetchone()
        if row is None:
            return None
        return self._row_to_config(row)

    def get_or_allocate_deploy_port(self, session_id: str) -> int:
        """Return existing deploy port for session, or allocate one if missing."""
        with self._lock:
            with self._connection() as conn:
                row = conn.execute(
                    "SELECT deploy_port FROM vibe_coding_config WHERE session_id=?",
                    (session_id,),
                ).fetchone()
                if row is None:
                    raise RuntimeError(f"Session not found: {session_id}")
                if row[0] is not None:
                    return int(row[0])

                used_ports = {
                    int(port)
                    for (port,) in conn.execute(
                        "SELECT deploy_port FROM vibe_coding_config WHERE deploy_port IS NOT NULL"
                    ).fetchall()
                }
                allocated: int | None = None
                for port in range(
                    self._DEPLOY_PORT_RANGE_START,
                    self._DEPLOY_PORT_RANGE_END + 1,
                ):
                    if port not in used_ports:
                        allocated = port
                        break
                if allocated is None:
                    raise RuntimeError(
                        f"No available deploy port in range "
                        f"{self._DEPLOY_PORT_RANGE_START}-{self._DEPLOY_PORT_RANGE_END}"
                    )
                conn.execute(
                    "UPDATE vibe_coding_config SET deploy_port=? WHERE session_id=?",
                    (allocated, session_id),
                )
                conn.commit()
                return allocated

    def set_deploy_meta(
        self,
        session_id: str,
        deploy_version: str | None = None,
        max_version: str | None = None,
        deploy_service: str | None = None,
    ) -> None:
        with self._lock:
            with self._connection() as conn:
                updates: list[str] = []
                params: list[str | None] = []

                if deploy_version is not None:
                    updates.append("deploy_version=?")
                    params.append(deploy_version)
                if max_version is not None:
                    updates.append("max_version=?")
                    params.append(max_version)
                if deploy_service is not None:
                    updates.append("deploy_service=?")
                    params.append(deploy_service)

                if not updates:
                    return

                params.append(session_id)
                rows = conn.execute(
                    f"UPDATE vibe_coding_config SET {', '.join(updates)} WHERE session_id=?",
                    params,
                ).rowcount
                if rows == 0:
                    raise RuntimeError(f"Session not found: {session_id}")
                conn.commit()

    def create_deploy_record(
        self,
        session_id: str,
        version: str,
        release_path: str,
        note: str | None = None,
    ) -> None:
        with self._lock:
            with self._connection() as conn:
                try:
                    conn.execute(
                        """
                        INSERT INTO vibe_coding_deploy (session_id, version, release_path, note)
                        VALUES (?, ?, ?, ?)
                        """,
                        (session_id, version, release_path, note),
                    )
                except sqlite3.IntegrityError as exc:
                    raise RuntimeError(
                        f"Deploy version {version} already exists for session {session_id}"
                    ) from exc
                conn.commit()

    def list_deploy_records(self, session_id: str) -> list[VibeCodingDeployRecord]:
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT version, release_path, note, created_at
                FROM vibe_coding_deploy
                WHERE session_id=?
                ORDER BY created_at DESC, id DESC
                """,
                (session_id,),
            ).fetchall()
        return [
            self._row_to_deploy_record(row)
            for row in rows
        ]

    def get_deploy_record(self, session_id: str, version: str) -> VibeCodingDeployRecord | None:
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT version, release_path, note, created_at
                FROM vibe_coding_deploy
                WHERE session_id=? AND version=?
                """,
                (session_id, version),
            ).fetchone()
        if row is None:
            return None
        return self._row_to_deploy_record(row)

    def delete_deploy_record(self, session_id: str, version: str) -> str | None:
        """Delete one deploy record and return its release path."""
        with self._lock:
            with self._connection() as conn:
                row = conn.execute(
                    """
                    SELECT release_path
                    FROM vibe_coding_deploy
                    WHERE session_id=? AND version=?
                    """,
                    (session_id, version),
                ).fetchone()
                if row is None:
                    return None

                deleted = conn.execute(
                    """
                    DELETE FROM vibe_coding_deploy
                    WHERE session_id=? AND version=?
                    """,
                    (session_id, version),
                ).rowcount
                if deleted == 0:
                    return None

                config = conn.execute(
                    """
                    SELECT deploy_version, max_version
                    FROM vibe_coding_config
                    WHERE session_id=?
                    """,
                    (session_id,),
                ).fetchone()
                if config is None:
                    raise RuntimeError(f"Session config not found: {session_id}")

                config_deploy_version, config_max_version = config
                latest_row = conn.execute(
                    """
                    SELECT version
                    FROM vibe_coding_deploy
                    WHERE session_id=?
                    ORDER BY created_at DESC, id DESC
                    LIMIT 1
                    """,
                    (session_id,),
                ).fetchone()
                latest_version = latest_row[0] if latest_row else None

                updates: list[str] = []
                params: list[str | None] = []
                if config_max_version == version:
                    updates.append("max_version=?")
                    params.append(latest_version)
                if config_deploy_version == version:
                    updates.append("deploy_version=?")
                    params.append(latest_version)

                if updates:
                    params.append(session_id)
                    conn.execute(
                        f"UPDATE vibe_coding_config SET {', '.join(updates)} WHERE session_id=?",
                        params,
                    )

                conn.commit()

        return str(row[0])

    def delete(self, session_id: str) -> bool:
        with self._lock:
            with self._connection() as conn:
                conn.execute(
                    "DELETE FROM vibe_coding_deploy WHERE session_id=?",
                    (session_id,),
                )
                cursor = conn.execute(
                    "DELETE FROM vibe_coding_config WHERE session_id=?", (session_id,)
                )
                conn.commit()
        return cursor.rowcount > 0

    @staticmethod
    def _row_to_config(row: tuple) -> VibeCodingConfig:
        (
            sid,
            name,
            coding_template,
            test_port,
            deploy_port,
            deploy_version,
            max_version,
            test_service,
            deploy_service,
        ) = row
        return VibeCodingConfig(
            session_id=str(sid),
            name=str(name) if name is not None else "",
            coding_template=str(coding_template) if coding_template is not None else "",
            test_port=int(test_port),
            deploy_port=int(deploy_port) if deploy_port is not None else None,
            deploy_version=str(deploy_version) if deploy_version is not None else None,
            max_version=str(max_version) if max_version is not None else None,
            test_service=str(test_service) if test_service is not None else None,
            deploy_service=str(deploy_service) if deploy_service is not None else None,
        )

    @staticmethod
    def _row_to_deploy_record(row: tuple) -> VibeCodingDeployRecord:
        version, release_path, note, created_at = row
        return VibeCodingDeployRecord(
            version=str(version),
            release_path=str(release_path),
            note=str(note) if note is not None else None,
            created_at=str(created_at),
        )
