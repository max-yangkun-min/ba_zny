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
    test_service: str | None
    deploy_service: str | None


class VibeCodingConfigStore:
    """SQLite-backed vibe coding config store. Uses the same DB as sessions."""

    _PORT_RANGE_START = 21000
    _PORT_RANGE_END = 23000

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
                test_service    TEXT,
                deploy_service  TEXT
            )
            """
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
        conn.commit()

    def create(
        self,
        session_id: str,
        name: str,
        coding_template: str,
        test_port: int | None,
        deploy_port: int | None = None,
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
                    "(session_id, name, coding_template, test_port, deploy_port, test_service, deploy_service) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (session_id, name, coding_template, test_port, deploy_port, test_service, deploy_service),
                )
                conn.commit()
        return VibeCodingConfig(
            session_id=session_id,
            name=name,
            coding_template=coding_template,
            test_port=test_port,
            deploy_port=deploy_port,
            test_service=test_service,
            deploy_service=deploy_service,
        )

    def list_for_user(self, user_id: str) -> list[VibeCodingConfig]:
        with self._connection() as conn:
            rows = conn.execute(
                "SELECT vc.session_id, vc.name, vc.coding_template, vc.test_port, vc.deploy_port, "
                "       vc.test_service, vc.deploy_service "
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
                "       test_service, deploy_service "
                "FROM vibe_coding_config WHERE session_id=?",
                (session_id,),
            ).fetchone()
        if row is None:
            return None
        return self._row_to_config(row)

    def delete(self, session_id: str) -> bool:
        with self._lock:
            with self._connection() as conn:
                cursor = conn.execute(
                    "DELETE FROM vibe_coding_config WHERE session_id=?", (session_id,)
                )
                conn.commit()
        return cursor.rowcount > 0

    @staticmethod
    def _row_to_config(row: tuple) -> VibeCodingConfig:
        sid, name, coding_template, test_port, deploy_port, test_service, deploy_service = row
        return VibeCodingConfig(
            session_id=str(sid),
            name=str(name) if name is not None else "",
            coding_template=str(coding_template) if coding_template is not None else "",
            test_port=int(test_port),
            deploy_port=int(deploy_port) if deploy_port is not None else None,
            test_service=str(test_service) if test_service is not None else None,
            deploy_service=str(deploy_service) if deploy_service is not None else None,
        )
