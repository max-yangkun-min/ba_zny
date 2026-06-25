"""SQLite-backed sandbox host port pool."""

from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
import sqlite3
import socket
import threading
import time

from blade_agent.host.sqlite_utils import connect_sqlite

HOST_PORT_START = 21000
HOST_PORT_END = 25000
DEFAULT_ALLOCATION_COUNT = 3


@dataclass(frozen=True, slots=True)
class PortBinding:
    host_port: int
    container_port: int


class SandboxPortPoolError(Exception):
    """Base error for sandbox port pool failures."""


class SandboxPortPoolExhausted(SandboxPortPoolError):
    """Not enough free ports remain in the pool."""


@dataclass(frozen=True, slots=True)
class PortReclaimed:
    session_id: str
    old_ports: list[int]


class SandboxPortPool:
    """Manage persistent host port allocations for sandbox sessions."""

    def __init__(
        self,
        db_path: Path,
        *,
        conn: sqlite3.Connection | None = None,
        host_port_start: int = HOST_PORT_START,
        host_port_end: int = HOST_PORT_END,
    ) -> None:
        if host_port_end < host_port_start:
            raise ValueError("host_port_end must be greater than or equal to host_port_start")
        self._db_path = db_path
        self._external_conn = conn
        self._lock = threading.Lock()
        self._host_port_start = host_port_start
        self._host_port_end = host_port_end
        with self._connection() as active_conn:
            self._ensure_schema(active_conn)

    def _connect(self) -> sqlite3.Connection:
        return connect_sqlite(
            self._db_path,
            pragmas=("PRAGMA journal_mode=WAL", "PRAGMA busy_timeout=5000"),
        )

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
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sandbox_port_change_notifications (
                session_id TEXT PRIMARY KEY,
                old_ports TEXT NOT NULL,
                created_at REAL NOT NULL
            )
            """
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
                      AND host_port BETWEEN ? AND ?
                    ORDER BY host_port
                    """,
                    (self._host_port_start, self._host_port_end),
                ).fetchall()
            ]
            unavailable = (
                unavailable_host_ports
                if unavailable_host_ports is not None
                else set()
            )
            ports = _first_contiguous_block_with_probe(candidates, count, unavailable)
            if ports is None:
                self._reclaim_within_txn(conn, count)
                candidates = [
                    int(row[0])
                    for row in conn.execute(
                        """
                        SELECT host_port
                        FROM sandbox_port_pool
                        WHERE session_id IS NULL
                          AND host_port BETWEEN ? AND ?
                        ORDER BY host_port
                        """,
                        (self._host_port_start, self._host_port_end),
                    ).fetchall()
                ]
                ports = _first_contiguous_block_with_probe(candidates, count, unavailable)
            if ports is None:
                conn.rollback()
                raise SandboxPortPoolExhausted(
                    f"端口池已耗尽，无法为会话分配连续 {count} 个端口"
                )

            now = time.time()
            bindings: list[PortBinding] = []
            for host_port in ports:
                conn.execute(
                    """
                    UPDATE sandbox_port_pool
                    SET session_id=?, container_port=?, allocated_at=?, released_at=NULL
                    WHERE host_port=? AND session_id IS NULL
                    """,
                    (session_id, host_port, now, host_port),
                )
                bindings.append(PortBinding(host_port, host_port))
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

    def reconcile(self) -> int:
        """释放 sessions 表中已不存在的会话所占端口。"""
        with self._connection() as conn:
            now = time.time()
            cursor = conn.execute(
                """
                UPDATE sandbox_port_pool
                SET session_id=NULL,
                    container_port=NULL,
                    allocated_at=NULL,
                    released_at=?
                WHERE session_id IS NOT NULL
                  AND session_id NOT IN (SELECT id FROM sessions)
                """,
                (now,),
            )
            conn.commit()
            return int(cursor.rowcount)

    def reclaim_ports(self, needed_count: int) -> list[PortReclaimed]:
        """回收未置顶会话的端口，按 last_sequence ASC 排序。"""
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                reclaimed = self._reclaim_within_txn(conn, needed_count)
            except Exception:
                conn.rollback()
                raise
            conn.commit()
            return reclaimed

    def _reclaim_within_txn(
        self,
        conn: sqlite3.Connection,
        needed_count: int,
    ) -> list[PortReclaimed]:
        try:
            candidates = conn.execute(
            """
            SELECT DISTINCT sp.session_id
            FROM sandbox_port_pool sp
            JOIN sessions s ON sp.session_id = s.id
            WHERE sp.session_id IS NOT NULL
              AND s.is_pinned = 0
            ORDER BY s.last_sequence ASC
            """,
        ).fetchall()
        except sqlite3.OperationalError:
            return []
        reclaimed: list[PortReclaimed] = []
        freed = 0
        now = time.time()
        for (sid,) in candidates:
            if freed >= needed_count:
                break
            old_ports = [
                int(r[0])
                for r in conn.execute(
                    "SELECT host_port FROM sandbox_port_pool "
                    "WHERE session_id=? ORDER BY host_port",
                    (sid,),
                ).fetchall()
            ]
            if not old_ports:
                continue
            cursor = conn.execute(
                """
                UPDATE sandbox_port_pool
                SET session_id=NULL, container_port=NULL,
                    allocated_at=NULL, released_at=?
                WHERE session_id=?
                """,
                (now, sid),
            )
            freed += cursor.rowcount
            conn.execute(
                """
                INSERT OR REPLACE INTO sandbox_port_change_notifications
                (session_id, old_ports, created_at) VALUES (?, ?, ?)
                """,
                (sid, json.dumps(old_ports), now),
            )
            reclaimed.append(PortReclaimed(session_id=sid, old_ports=old_ports))
        return reclaimed

    def consume_port_change_notification(
        self,
        session_id: str,
    ) -> list[int] | None:
        """读取并删除端口变更通知，返回旧端口列表。"""
        session_id = session_id.strip()
        if not session_id:
            return None
        with self._connection() as conn:
            row = conn.execute(
                "SELECT old_ports FROM sandbox_port_change_notifications WHERE session_id=?",
                (session_id,),
            ).fetchone()
            if row is None:
                return None
            conn.execute(
                "DELETE FROM sandbox_port_change_notifications WHERE session_id=?",
                (session_id,),
            )
            conn.commit()
            return json.loads(row[0])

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
            ORDER BY host_port
            """,
            (session_id,),
        ).fetchall()
        return [PortBinding(int(row[0]), int(row[1])) for row in rows]


def _first_contiguous_block_with_probe(
    candidates: list[int],
    count: int,
    known_unavailable: set[int],
) -> list[int] | None:
    """在候选端口中找到第一个连续块，对未知端口懒探测可用性。"""
    if count < 1:
        return None
    check_ipv6 = _ipv6_loopback_available()
    run: list[int] = []
    previous: int | None = None
    for port in candidates:
        if port in known_unavailable:
            run = []
            previous = None
            continue
        if not _can_bind_port(port, socket.AF_INET) or (
            check_ipv6 and not _can_bind_port(port, socket.AF_INET6)
        ):
            known_unavailable.add(port)
            run = []
            previous = None
            continue
        if previous is None or port == previous + 1:
            run.append(port)
        else:
            run = [port]
        if len(run) == count:
            return run
        previous = port
    return None


def _ipv6_loopback_available() -> bool:
    return socket.has_ipv6 and _can_bind_port(0, socket.AF_INET6)


def _can_bind_port(port: int, family: socket.AddressFamily) -> bool:
    host = "0.0.0.0" if family == socket.AF_INET else "::"
    try:
        with socket.socket(family, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((host, port))
    except OSError:
        return False
    return True
