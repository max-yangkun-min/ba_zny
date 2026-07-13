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
DEFAULT_USER_BLOCK_SIZE = 10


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
        # A user's Docker publish block is immutable for the life of this
        # service. Cache it after the first lookup so chat fallbacks do not
        # serialize repeated database reads behind the global pool lock.
        self._user_block_cache: dict[str, tuple[PortBinding, ...]] = {}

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

    # (表名, 老单列 PK, 复合 PK 之外的数据列 DDL, 数据列名)。老库 PK 是单列
    # （host_port / session_id），必须整表重建成 (host_id, ...) 复合 PK——新代码
    # 的 on_conflict_do_*(index_elements=[...]) 冲突目标要求存在完全匹配的唯一
    # 约束，仅 ADD COLUMN 不改 PK 的话，升级后第一次 upsert 就报
    # "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint"。
    _LEGACY_REBUILDS = (
        (
            "sandbox_port_pool",
            "host_port INTEGER NOT NULL",
            "session_id TEXT, container_port INTEGER, allocated_at REAL, released_at REAL",
            ("session_id", "container_port", "allocated_at", "released_at"),
        ),
        (
            "sandbox_port_change_notifications",
            "session_id TEXT NOT NULL",
            "old_ports TEXT NOT NULL, created_at REAL NOT NULL",
            ("old_ports", "created_at"),
        ),
    )

    def _ensure_sqlite_legacy_columns(self) -> None:
        """老库（无 host_id 列、单列 PK）整表重建为复合 PK，数据回填本机 host_id。"""
        engine = db.get_engine(self._db_path)
        with engine.begin() as conn:
            for table, old_pk_ddl, data_cols_ddl, data_cols in self._LEGACY_REBUILDS:
                cols = {row[1] for row in conn.exec_driver_sql(f"PRAGMA table_info({table})")}
                if "host_id" in cols:
                    continue  # 新建库或已重建过
                old_pk = old_pk_ddl.split()[0]
                data_col_list = ", ".join(data_cols)
                conn.exec_driver_sql(
                    f"CREATE TABLE {table}_new (host_id TEXT NOT NULL, {old_pk_ddl}, "
                    f"{data_cols_ddl}, PRIMARY KEY (host_id, {old_pk}))"
                )
                conn.exec_driver_sql(
                    f"INSERT INTO {table}_new (host_id, {old_pk}, {data_col_list}) "
                    f"SELECT ?, {old_pk}, {data_col_list} FROM {table}",
                    (self._host_id,),
                )
                conn.exec_driver_sql(f"DROP TABLE {table}")
                conn.exec_driver_sql(f"ALTER TABLE {table}_new RENAME TO {table}")
            port_cols = {
                row[1] for row in conn.exec_driver_sql("PRAGMA table_info(sandbox_port_pool)")
            }
            if "user_id" not in port_cols:
                conn.exec_driver_sql("ALTER TABLE sandbox_port_pool ADD COLUMN user_id TEXT")
            if "lease_session_id" not in port_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE sandbox_port_pool ADD COLUMN lease_session_id TEXT"
                )
            # Old per-session reservations cannot describe a user block. The
            # startup legacy-container cleanup makes them safe to release.
            conn.exec_driver_sql(
                "UPDATE sandbox_port_pool SET session_id = NULL, container_port = NULL, "
                "allocated_at = NULL, user_id = NULL, lease_session_id = NULL "
                "WHERE user_id IS NULL AND session_id IS NOT NULL"
            )
            conn.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS idx_sandbox_port_session "
                "ON sandbox_port_pool(host_id, session_id)"
            )

    def _ensure_prefilled(self) -> None:
        """把配置端口段补齐成本 host_id 下的空槽（幂等，已有行原样保留）。
        不能按 count>0 提前返回——端口段扩容/换段重启后，新增端口必须补进
        池子，否则 _free_candidates 只看得到旧行、误报耗尽（老代码每次 init
        都 INSERT OR IGNORE 全段，语义保持一致）。"""
        with self._sessionmaker() as s:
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

            user_id = s.execute(
                sa.select(SessionRow.user_id).where(SessionRow.id == session_id)
            ).scalar_one_or_none()
            if not user_id:
                raise SandboxPortPoolError(f"session {session_id!r} has no user_id")
            block = self._user_block(s, str(user_id))
            unavailable = unavailable_host_ports if unavailable_host_ports is not None else set()
            if not block:
                candidates = self._free_candidates(s)
                ports = _first_contiguous_block_with_probe(
                    candidates, DEFAULT_USER_BLOCK_SIZE, unavailable
                )
                if ports is None:
                    s.rollback()
                    raise SandboxPortPoolExhausted(
                        f"端口池已耗尽，无法为用户分配连续 {DEFAULT_USER_BLOCK_SIZE} 个端口"
                    )
                now = time.time()
                for host_port in ports:
                    s.execute(
                        sa.update(SandboxPortPoolRow)
                        .where(
                            SandboxPortPoolRow.host_id == self._host_id,
                            SandboxPortPoolRow.host_port == host_port,
                            SandboxPortPoolRow.user_id.is_(None),
                        )
                        .values(user_id=str(user_id), allocated_at=now, released_at=None)
                    )
                block = ports
            leased = set(
                s.execute(
                    sa.select(SandboxPortPoolRow.host_port).where(
                        SandboxPortPoolRow.host_id == self._host_id,
                        SandboxPortPoolRow.user_id == str(user_id),
                        SandboxPortPoolRow.lease_session_id.isnot(None),
                    )
                ).scalars()
            )
            ports = [port for port in block if port not in leased][:count]
            if len(ports) != count:
                s.rollback()
                raise SandboxPortPoolExhausted(
                    f"用户端口块已耗尽，无法为会话分配 {count} 个端口"
                )

            now = time.time()
            bindings: list[PortBinding] = []
            for host_port in ports:
                s.execute(
                    sa.update(SandboxPortPoolRow)
                    .where(
                        SandboxPortPoolRow.host_id == self._host_id,
                        SandboxPortPoolRow.host_port == host_port,
                        SandboxPortPoolRow.lease_session_id.is_(None),
                    )
                    .values(
                        session_id=session_id,
                        lease_session_id=session_id,
                        container_port=host_port,
                        allocated_at=now,
                        released_at=None,
                    )
                )
                bindings.append(PortBinding(host_port, host_port))
            s.commit()
            return bindings

    def ensure_user_block(
        self,
        user_id: str,
        unavailable_host_ports: set[int] | None = None,
    ) -> list[PortBinding]:
        """Reserve the immutable publish block before a user sandbox is created."""
        user_id = user_id.strip()
        if not user_id:
            raise ValueError("user_id is required")
        with self._lock:
            cached = self._user_block_cache.get(user_id)
            if cached is not None:
                return list(cached)
            with self._sessionmaker() as s:
                self._lock_pool(s)
                block = self._user_block(s, user_id)
                if not block:
                    unavailable = (
                        unavailable_host_ports
                        if unavailable_host_ports is not None
                        else set()
                    )
                    ports = _first_contiguous_block_with_probe(
                        self._free_candidates(s), DEFAULT_USER_BLOCK_SIZE, unavailable
                    )
                    if ports is None:
                        raise SandboxPortPoolExhausted(
                            "端口池已耗尽，无法为用户分配连续 "
                            f"{DEFAULT_USER_BLOCK_SIZE} 个端口"
                        )
                    now = time.time()
                    for host_port in ports:
                        s.execute(
                            sa.update(SandboxPortPoolRow)
                            .where(
                                SandboxPortPoolRow.host_id == self._host_id,
                                SandboxPortPoolRow.host_port == host_port,
                                SandboxPortPoolRow.user_id.is_(None),
                            )
                            .values(
                                user_id=user_id,
                                allocated_at=now,
                                released_at=None,
                            )
                        )
                    s.commit()
                    block = ports
                else:
                    s.commit()
            bindings = tuple(PortBinding(port, port) for port in block)
            self._user_block_cache[user_id] = bindings
            return list(bindings)

    def _free_candidates(self, s: Session) -> list[int]:
        rows = s.execute(
            sa.select(SandboxPortPoolRow.host_port)
            .where(
                SandboxPortPoolRow.host_id == self._host_id,
                SandboxPortPoolRow.user_id.is_(None),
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
                    SandboxPortPoolRow.lease_session_id == session_id,
                )
                .values(session_id=None, lease_session_id=None, container_port=None, released_at=now)
            )
            s.commit()
            return db.rowcount(result)

    def list_by_session(self, session_id: str) -> list[PortBinding]:
        session_id = session_id.strip()
        if not session_id:
            return []
        with self._sessionmaker() as s:
            return self._active_bindings(s, session_id)

    def list_user_block(self, user_id: str) -> list[PortBinding]:
        """Return the whole immutable Docker publish block for a user."""
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(SandboxPortPoolRow.host_port).where(
                    SandboxPortPoolRow.host_id == self._host_id,
                    SandboxPortPoolRow.user_id == user_id,
                ).order_by(SandboxPortPoolRow.host_port)
            ).scalars()
            return [PortBinding(int(port), int(port)) for port in rows]

    def _user_block(self, s: Session, user_id: str) -> list[int]:
        return [
            int(port) for port in s.execute(
                sa.select(SandboxPortPoolRow.host_port).where(
                    SandboxPortPoolRow.host_id == self._host_id,
                    SandboxPortPoolRow.user_id == user_id,
                ).order_by(SandboxPortPoolRow.host_port)
            ).scalars()
        ]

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
                    SandboxPortPoolRow.lease_session_id.isnot(None),
                    ~SandboxPortPoolRow.lease_session_id.in_(sa.select(SessionRow.id)),
                )
                .values(
                    session_id=None,
                    lease_session_id=None,
                    container_port=None,
                    released_at=now,
                )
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
                SandboxPortPoolRow.lease_session_id == session_id,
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
