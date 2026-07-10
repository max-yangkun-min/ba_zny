"""sandbox 主机端口池——SQLAlchemy ORM，双 SQLite/PG。

端口是宿主机物理资源（分配时对本机做真实 bind() 探测），用户已拍板进 PG 并按
``host_id`` 分区（多实例部署时各机互不可见；单机部署 host_id 恒定，等价于原语义）。
见 docs/specs/260710-host-pg-migration/04-payload日志与端口池.md §2。
"""

from __future__ import annotations

import json
import socket
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from blade_agent.host import db
from blade_agent.host.db import get_host_id  # noqa: F401 — re-export，见 host/db.py 的说明
from blade_agent.host.db_models import (
    Base,
    SandboxPortChangeNotification,
    SandboxPortPoolRow,
    SessionRow,
)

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
        self._host_port_start = host_port_start
        self._host_port_end = host_port_end
        self._host_id = get_host_id()
        self._lock = threading.Lock()  # 进程内序列化 allocate/reclaim（单进程部署已充分）

        if conn is not None:
            engine = sa.create_engine(
                "sqlite://", creator=lambda: conn, poolclass=StaticPool, future=True
            )
            Base.metadata.create_all(engine, checkfirst=True)
            self._sessionmaker = sessionmaker(
                bind=engine, autoflush=False, expire_on_commit=False, future=True
            )
        else:
            self._sessionmaker = db.get_sessionmaker(db_path)
            if db.is_sqlite(db_path):
                self._ensure_sqlite_legacy_columns()

        self._ensure_prefilled()

    # ------------------------------------------------------------------
    # Schema / prefill
    # ------------------------------------------------------------------

    def _ensure_sqlite_legacy_columns(self) -> None:
        """老库无 host_id 列（单机语义等价，PK 不改，仅补列+回填本机）。"""
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            for table in ("sandbox_port_pool", "sandbox_port_change_notifications"):
                cols = {row[1] for row in conn.exec_driver_sql(f"PRAGMA table_info({table})")}
                if "host_id" not in cols:
                    try:
                        conn.exec_driver_sql(
                            f"ALTER TABLE {table} ADD COLUMN host_id TEXT NOT NULL DEFAULT ''"
                        )
                    except Exception:  # noqa: BLE001 — 表本次由 create_all 新建，已带该列
                        continue
                    conn.exec_driver_sql(
                        f"UPDATE {table} SET host_id=? WHERE host_id=''", (self._host_id,)
                    )

    def _ensure_prefilled(self) -> None:
        """本 host_id 首次出现时，把端口段预填成 host_id 下的全量空槽。"""
        with self._sessionmaker() as s:
            count = s.execute(
                sa.select(sa.func.count())
                .select_from(SandboxPortPoolRow)
                .where(SandboxPortPoolRow.host_id == self._host_id)
            ).scalar_one()
            if count > 0:
                return
            rows = [
                {"host_id": self._host_id, "host_port": port}
                for port in range(self._host_port_start, self._host_port_end + 1)
            ]
            stmt = db.dialect_insert(s)(SandboxPortPoolRow).on_conflict_do_nothing(
                index_elements=["host_id", "host_port"]
            )
            s.execute(stmt, rows)
            s.commit()

    # ------------------------------------------------------------------
    # Allocation
    # ------------------------------------------------------------------

    def _lock_pool(self, s: Session) -> None:
        if db.is_postgresql(s):
            s.execute(sa.text("SELECT pg_advisory_xact_lock(:k)"), {"k": db.PG_PORT_POOL_LOCK_KEY})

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

        with self._lock, self._sessionmaker() as s:
            self._lock_pool(s)
            existing = self._active_bindings(s, session_id)
            if existing:
                if len(existing) != count:
                    s.rollback()
                    raise SandboxPortPoolError(
                        f"session {session_id!r} already has {len(existing)} ports allocated"
                    )
                s.commit()
                return existing

            candidates = self._free_candidates(s)
            unavailable = unavailable_host_ports if unavailable_host_ports is not None else set()
            ports = _first_contiguous_block_with_probe(candidates, count, unavailable)
            if ports is None:
                self._reclaim_within_txn(s, count)
                candidates = self._free_candidates(s)
                ports = _first_contiguous_block_with_probe(candidates, count, unavailable)
            if ports is None:
                s.rollback()
                raise SandboxPortPoolExhausted(
                    f"端口池已耗尽，无法为会话分配连续 {count} 个端口"
                )

            now = time.time()
            bindings: list[PortBinding] = []
            for host_port in ports:
                s.execute(
                    sa.update(SandboxPortPoolRow)
                    .where(
                        SandboxPortPoolRow.host_id == self._host_id,
                        SandboxPortPoolRow.host_port == host_port,
                        SandboxPortPoolRow.session_id.is_(None),
                    )
                    .values(
                        session_id=session_id,
                        container_port=host_port,
                        allocated_at=now,
                        released_at=None,
                    )
                )
                bindings.append(PortBinding(host_port, host_port))
            s.commit()
            return bindings

    def _free_candidates(self, s: Session) -> list[int]:
        rows = s.execute(
            sa.select(SandboxPortPoolRow.host_port)
            .where(
                SandboxPortPoolRow.host_id == self._host_id,
                SandboxPortPoolRow.session_id.is_(None),
                SandboxPortPoolRow.host_port.between(self._host_port_start, self._host_port_end),
            )
            .order_by(SandboxPortPoolRow.host_port)
        ).all()
        return [int(row[0]) for row in rows]

    def release(self, session_id: str) -> int:
        session_id = session_id.strip()
        if not session_id:
            return 0
        with self._sessionmaker() as s:
            now = time.time()
            result = s.execute(
                sa.update(SandboxPortPoolRow)
                .where(
                    SandboxPortPoolRow.host_id == self._host_id,
                    SandboxPortPoolRow.session_id == session_id,
                )
                .values(session_id=None, container_port=None, allocated_at=None, released_at=now)
            )
            s.commit()
            return db.rowcount(result)

    def list_by_session(self, session_id: str) -> list[PortBinding]:
        session_id = session_id.strip()
        if not session_id:
            return []
        with self._sessionmaker() as s:
            return self._active_bindings(s, session_id)

    def allocated_session_ids(self) -> set[str]:
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(sa.distinct(SandboxPortPoolRow.session_id)).where(
                    SandboxPortPoolRow.host_id == self._host_id,
                    SandboxPortPoolRow.session_id.isnot(None),
                )
            ).all()
        return {str(row[0]) for row in rows if row[0]}

    def reconcile(self) -> int:
        """释放 sessions 表中已不存在的会话所占端口（本机分区内）。"""
        with self._sessionmaker() as s:
            now = time.time()
            result = s.execute(
                sa.update(SandboxPortPoolRow)
                .where(
                    SandboxPortPoolRow.host_id == self._host_id,
                    SandboxPortPoolRow.session_id.isnot(None),
                    ~SandboxPortPoolRow.session_id.in_(sa.select(SessionRow.id)),
                )
                .values(session_id=None, container_port=None, allocated_at=None, released_at=now)
            )
            s.commit()
            return db.rowcount(result)

    def reclaim_ports(self, needed_count: int) -> list[PortReclaimed]:
        """回收未置顶会话的端口，按 last_sequence ASC 排序（本机分区内）。"""
        with self._lock, self._sessionmaker() as s:
            self._lock_pool(s)
            try:
                reclaimed = self._reclaim_within_txn(s, needed_count)
            except Exception:
                s.rollback()
                raise
            s.commit()
            return reclaimed

    def _reclaim_within_txn(self, s: Session, needed_count: int) -> list[PortReclaimed]:
        # SELECT DISTINCT session_id 但 ORDER BY last_sequence：PG 要求 DISTINCT
        # 的列集合覆盖 ORDER BY 引用的列，SQLite 不检查、PG 直接报
        # InvalidColumnReference。把 last_sequence 一起放进 DISTINCT 的列里
        # （同一 session_id 经 JOIN 只会对应唯一一个 last_sequence，不改变去重
        # 结果），两个方言都合法。
        candidates = s.execute(
            sa.select(sa.distinct(SandboxPortPoolRow.session_id), SessionRow.last_sequence)
            .select_from(SandboxPortPoolRow)
            .join(SessionRow, SandboxPortPoolRow.session_id == SessionRow.id)
            .where(
                SandboxPortPoolRow.host_id == self._host_id,
                SandboxPortPoolRow.session_id.isnot(None),
                SessionRow.is_pinned.is_(False),
            )
            .order_by(SessionRow.last_sequence.asc())
        ).all()
        reclaimed: list[PortReclaimed] = []
        freed = 0
        now = time.time()
        for sid, _last_sequence in candidates:
            if freed >= needed_count:
                break
            old_ports = [
                int(row[0])
                for row in s.execute(
                    sa.select(SandboxPortPoolRow.host_port)
                    .where(
                        SandboxPortPoolRow.host_id == self._host_id,
                        SandboxPortPoolRow.session_id == sid,
                    )
                    .order_by(SandboxPortPoolRow.host_port)
                ).all()
            ]
            if not old_ports:
                continue
            result = s.execute(
                sa.update(SandboxPortPoolRow)
                .where(
                    SandboxPortPoolRow.host_id == self._host_id,
                    SandboxPortPoolRow.session_id == sid,
                )
                .values(session_id=None, container_port=None, allocated_at=None, released_at=now)
            )
            freed += db.rowcount(result)
            stmt = db.dialect_insert(s)(SandboxPortChangeNotification).values(
                host_id=self._host_id, session_id=sid, old_ports=json.dumps(old_ports), created_at=now
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["host_id", "session_id"],
                set_={"old_ports": stmt.excluded.old_ports, "created_at": stmt.excluded.created_at},
            )
            s.execute(stmt)
            reclaimed.append(PortReclaimed(session_id=sid, old_ports=old_ports))
        return reclaimed

    def consume_port_change_notification(self, session_id: str) -> list[int] | None:
        """读取并删除端口变更通知，返回旧端口列表。"""
        session_id = session_id.strip()
        if not session_id:
            return None
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(SandboxPortChangeNotification.old_ports).where(
                    SandboxPortChangeNotification.host_id == self._host_id,
                    SandboxPortChangeNotification.session_id == session_id,
                )
            ).first()
            if row is None:
                return None
            s.execute(
                sa.delete(SandboxPortChangeNotification).where(
                    SandboxPortChangeNotification.host_id == self._host_id,
                    SandboxPortChangeNotification.session_id == session_id,
                )
            )
            s.commit()
            return json.loads(row[0])

    def _active_bindings(self, s: Session, session_id: str) -> list[PortBinding]:
        rows = s.execute(
            sa.select(SandboxPortPoolRow.host_port, SandboxPortPoolRow.container_port)
            .where(
                SandboxPortPoolRow.host_id == self._host_id,
                SandboxPortPoolRow.session_id == session_id,
            )
            .order_by(SandboxPortPoolRow.host_port)
        ).all()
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
