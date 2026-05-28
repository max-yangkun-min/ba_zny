"""SQLite-backed sandbox host port pool."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
import sqlite3
import socket
import threading
import time

HOST_PORT_START = 30000
HOST_PORT_END = 30499
CONTAINER_PORT_START = 5000
DEFAULT_ALLOCATION_COUNT = 5


@dataclass(frozen=True, slots=True)
class PortBinding:
    host_port: int
    container_port: int


class SandboxPortPoolError(Exception):
    """Base error for sandbox port pool failures."""


class SandboxPortPoolExhausted(SandboxPortPoolError):
    """Not enough free ports remain in the pool."""


class SandboxPortPool:
    """Manage persistent host port allocations for sandbox sessions."""

    def __init__(
        self,
        db_path: Path,
        *,
        conn: sqlite3.Connection | None = None,
        host_port_start: int = HOST_PORT_START,
        host_port_end: int = HOST_PORT_END,
        container_port_start: int = CONTAINER_PORT_START,
    ) -> None:
        if host_port_end < host_port_start:
            raise ValueError("host_port_end must be greater than or equal to host_port_start")
        self._db_path = db_path
        self._external_conn = conn
        self._lock = threading.Lock()
        self._host_port_start = host_port_start
        self._host_port_end = host_port_end
        self._container_port_start = container_port_start
        with self._connection() as active_conn:
            self._ensure_schema(active_conn)

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self._db_path), timeout=10, check_same_thread=False)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        if self._external_conn is not None:
            with self._lock:
                yield self._external_conn
            return
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = self._connect()
        try:
            yield conn
        finally:
            conn.close()

    def _ensure_schema(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sandbox_port_pool (
                host_port INTEGER PRIMARY KEY,
                session_id TEXT,
                container_port INTEGER,
                allocated_at REAL,
                released_at REAL
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_sandbox_port_session "
            "ON sandbox_port_pool(session_id)"
        )
        rows = [
            (port,)
            for port in range(self._host_port_start, self._host_port_end + 1)
        ]
        conn.executemany(
            "INSERT OR IGNORE INTO sandbox_port_pool (host_port) VALUES (?)",
            rows,
        )
        conn.commit()

    def allocate(
        self,
        session_id: str,
        count: int = DEFAULT_ALLOCATION_COUNT,
        unavailable_host_ports: set[int] | None = None,
    ) -> list[PortBinding]:
        session_id = session_id.strip()
        if not session_id:
            raise ValueError("session_id is required")
        if count < 1:
            raise ValueError("count must be greater than zero")
        unavailable = (
            unavailable_host_ports
            if unavailable_host_ports is not None
            else _detect_unavailable_host_ports(
                self._host_port_start,
                self._host_port_end,
            )
        )

        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = self._active_bindings(conn, session_id)
            if existing:
                if len(existing) != count:
                    conn.rollback()
                    raise SandboxPortPoolError(
                        f"session {session_id!r} already has {len(existing)} ports allocated"
                    )
                conn.commit()
                return existing

            candidates = [
                int(row[0])
                for row in conn.execute(
                    """
                    SELECT host_port
                    FROM sandbox_port_pool
                    WHERE session_id IS NULL
                    ORDER BY host_port
                    """
                ).fetchall()
                if int(row[0]) not in unavailable
            ]
            ports = _first_contiguous_block(candidates, count)
            if ports is None:
                conn.rollback()
                raise SandboxPortPoolExhausted(
                    f"端口池已耗尽，无法为会话分配连续 {count} 个端口"
                )

            now = time.time()
            bindings: list[PortBinding] = []
            for index, host_port in enumerate(ports):
                container_port = self._container_port_start + index
                conn.execute(
                    """
                    UPDATE sandbox_port_pool
                    SET session_id=?, container_port=?, allocated_at=?, released_at=NULL
                    WHERE host_port=? AND session_id IS NULL
                    """,
                    (session_id, container_port, now, host_port),
                )
                bindings.append(PortBinding(host_port, container_port))
            conn.commit()
            return bindings

    def release(self, session_id: str) -> int:
        session_id = session_id.strip()
        if not session_id:
            return 0
        with self._connection() as conn:
            now = time.time()
            cursor = conn.execute(
                """
                UPDATE sandbox_port_pool
                SET session_id=NULL,
                    container_port=NULL,
                    allocated_at=NULL,
                    released_at=?
                WHERE session_id=?
                """,
                (now, session_id),
            )
            conn.commit()
            return int(cursor.rowcount)

    def list_by_session(self, session_id: str) -> list[PortBinding]:
        session_id = session_id.strip()
        if not session_id:
            return []
        with self._connection() as conn:
            return self._active_bindings(conn, session_id)

    def allocated_session_ids(self) -> set[str]:
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT DISTINCT session_id
                FROM sandbox_port_pool
                WHERE session_id IS NOT NULL
                """
            ).fetchall()
        return {str(row[0]) for row in rows if row[0]}

    def reconcile(self, alive_session_ids: set[str]) -> int:
        normalized = {session_id for session_id in alive_session_ids if session_id}
        with self._connection() as conn:
            active_rows = conn.execute(
                """
                SELECT DISTINCT session_id
                FROM sandbox_port_pool
                WHERE session_id IS NOT NULL
                """
            ).fetchall()
            stale_ids = [
                str(row[0])
                for row in active_rows
                if str(row[0]) not in normalized
            ]
            if not stale_ids:
                return 0
            now = time.time()
            placeholders = ",".join("?" for _ in stale_ids)
            cursor = conn.execute(
                f"""
                UPDATE sandbox_port_pool
                SET session_id=NULL,
                    container_port=NULL,
                    allocated_at=NULL,
                    released_at=?
                WHERE session_id IN ({placeholders})
                """,
                (now, *stale_ids),
            )
            conn.commit()
            return int(cursor.rowcount)

    def _active_bindings(
        self,
        conn: sqlite3.Connection,
        session_id: str,
    ) -> list[PortBinding]:
        rows = conn.execute(
            """
            SELECT host_port, container_port
            FROM sandbox_port_pool
            WHERE session_id=?
            ORDER BY container_port, host_port
            """,
            (session_id,),
        ).fetchall()
        return [PortBinding(int(row[0]), int(row[1])) for row in rows]


def _detect_unavailable_host_ports(start: int, end: int) -> set[int]:
    unavailable: set[int] = set()
    check_ipv6 = _ipv6_loopback_available()
    for port in range(start, end + 1):
        if not _can_bind_port(port, socket.AF_INET) or (
            check_ipv6 and not _can_bind_port(port, socket.AF_INET6)
        ):
            unavailable.add(port)
    return unavailable


def _ipv6_loopback_available() -> bool:
    return socket.has_ipv6 and _can_bind_port(0, socket.AF_INET6)


def _first_contiguous_block(ports: list[int], count: int) -> list[int] | None:
    if count < 1:
        return None
    run: list[int] = []
    previous: int | None = None
    for port in ports:
        if previous is None or port == previous + 1:
            run.append(port)
        else:
            run = [port]
        if len(run) == count:
            return run
        previous = port
    return None


def _can_bind_port(port: int, family: socket.AddressFamily) -> bool:
    host = "0.0.0.0" if family == socket.AF_INET else "::"
    try:
        with socket.socket(family, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((host, port))
    except OSError:
        return False
    return True
