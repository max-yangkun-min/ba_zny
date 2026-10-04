"""sandbox 主机端口池——SQLAlchemy ORM，双 SQLite/PG。

端口是宿主机物理资源（分配时对本机做真实 bind() 探测），用户已拍板进 PG 并按
``host_id`` 分区（多实例部署时各机互不可见；单机部署 host_id 恒定，等价于原语义）。
见 docs/specs/260710-host-pg-migration/04-payload日志与端口池.md §2。
"""

from __future__ import annotations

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
    AppDevPortLeaseRow,
    Base,
    SandboxPortPoolRow,
)

HOST_PORT_START = 21000
HOST_PORT_END = 25000
DEFAULT_USER_BLOCK_SIZE = 10
RECENT_ALLOCATION_SECONDS = 10 * 60
RENEW_AFTER_SECONDS = RECENT_ALLOCATION_SECONDS / 2


@dataclass(frozen=True, slots=True)
class PortBinding:
    host_port: int
    container_port: int


class SandboxPortPoolError(Exception):
    """Base error for sandbox port pool failures."""


class SandboxPortPoolExhausted(SandboxPortPoolError):
    """Not enough free ports remain in the pool."""


class SandboxPortPool:
    """Manage persistent host port blocks shared by each user's sandbox."""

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
        self.lock_root = db_path.parent
        self._host_port_start = host_port_start
        self._host_port_end = host_port_end
        self._host_id = get_host_id()
        self._lock = threading.Lock()  # 进程内序列化分配、释放和对账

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
    # host_port，必须整表重建成 (host_id, host_port) 复合 PK——新代码
    # 的 on_conflict_do_*(index_elements=[...]) 冲突目标要求存在完全匹配的唯一
    # 约束，仅 ADD COLUMN 不改 PK 的话，升级后第一次 upsert 就报
    # "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint"。
    _LEGACY_REBUILDS = (
        (
            "sandbox_port_pool",
            "host_port INTEGER NOT NULL",
            "user_id TEXT, allocated_at REAL, released_at REAL",
            ("user_id", "allocated_at", "released_at"),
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
                source_data_cols = ", ".join(
                    column if column in cols else "NULL" for column in data_cols
                )
                conn.exec_driver_sql(
                    f"CREATE TABLE {table}_new (host_id TEXT NOT NULL, {old_pk_ddl}, "
                    f"{data_cols_ddl}, PRIMARY KEY (host_id, {old_pk}))"
                )
                conn.exec_driver_sql(
                    f"INSERT INTO {table}_new (host_id, {old_pk}, {data_col_list}) "
                    f"SELECT ?, {old_pk}, {source_data_cols} FROM {table}",
                    (self._host_id,),
                )
                conn.exec_driver_sql(f"DROP TABLE {table}")
                conn.exec_driver_sql(f"ALTER TABLE {table}_new RENAME TO {table}")
            port_cols = {
                row[1] for row in conn.exec_driver_sql("PRAGMA table_info(sandbox_port_pool)")
            }
            if "user_id" not in port_cols:
                conn.exec_driver_sql("ALTER TABLE sandbox_port_pool ADD COLUMN user_id TEXT")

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
    # User block allocation
    # ------------------------------------------------------------------

    def _lock_pool(self, s: Session) -> None:
        if db.is_postgresql(s):
            s.execute(sa.text("SELECT pg_advisory_xact_lock(:k)"), {"k": db.PG_PORT_POOL_LOCK_KEY})

    def ensure_user_block(
        self,
        user_id: str,
        unavailable_host_ports: set[int] | None = None,
        *,
        renew: bool = False,
    ) -> list[PortBinding]:
        """Return a user's block, renewing its grace period when needed."""
        user_id = user_id.strip()
        if not user_id:
            raise ValueError("user_id is required")
        with self._lock:
            while True:
                with self._sessionmaker() as s:
                    if not renew:
                        block_rows = self._user_block(s, user_id)
                        cutoff = time.time() - RENEW_AFTER_SECONDS
                        if block_rows and all(
                            allocated_at is not None
                            and allocated_at > cutoff
                            for _, allocated_at in block_rows
                        ):
                            return [PortBinding(port, port) for port, _ in block_rows]
                    self._lock_pool(s)
                    block_rows = self._user_block(s, user_id)
                    block = [port for port, _ in block_rows]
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
                        result = s.execute(
                            sa.update(SandboxPortPoolRow)
                            .where(
                                SandboxPortPoolRow.host_id == self._host_id,
                                SandboxPortPoolRow.host_port.in_(ports),
                                SandboxPortPoolRow.user_id.is_(None),
                            )
                            .values(user_id=user_id, allocated_at=now, released_at=None)
                        )
                        if db.rowcount(result) != len(ports):
                            # Another process won some or all slots. Roll back
                            # the entire block and select again in a fresh txn.
                            s.rollback()
                            continue
                        s.commit()
                        block = ports
                    else:
                        # Conversation turns renew halfway through the grace period;
                        # container creation forces renewal before Docker work.
                        now = time.time()
                        if renew or any(
                            allocated_at is None or allocated_at <= now - RENEW_AFTER_SECONDS
                            for _, allocated_at in block_rows
                        ):
                            s.execute(
                                sa.update(SandboxPortPoolRow)
                                .where(
                                    SandboxPortPoolRow.host_id == self._host_id,
                                    SandboxPortPoolRow.user_id == user_id,
                                )
                                .values(allocated_at=now)
                            )
                        s.commit()
                return [PortBinding(port, port) for port in block]

    def release_user_block(self, user_id: str) -> int:
        """Release a user's block after their persistent containers are deleted."""
        with self._lock, self._sessionmaker() as s:
            self._lock_pool(s)
            ports = [port for port, _ in self._user_block(s, user_id)]
            count = self._release_block(s, user_id, ports, now=time.time())
            s.commit()
            return count

    def stale_user_ids(self, *, now: float | None = None) -> set[str]:
        """Get candidates; callers must check Docker again under each user lock."""
        cutoff = (time.time() if now is None else now) - RECENT_ALLOCATION_SECONDS
        with self._sessionmaker() as s:
            rows = s.execute(
                sa.select(SandboxPortPoolRow.user_id)
                .where(
                    SandboxPortPoolRow.host_id == self._host_id,
                    SandboxPortPoolRow.user_id.is_not(None),
                )
                .group_by(SandboxPortPoolRow.user_id)
                .having(sa.or_(
                    sa.func.max(SandboxPortPoolRow.allocated_at) <= cutoff,
                    sa.func.max(SandboxPortPoolRow.allocated_at).is_(None),
                ))
            ).scalars()
            return {str(user_id) for user_id in rows}

    def release_if_stale(self, user_id: str, *, now: float | None = None) -> int:
        """Recheck the grace period after the caller has locked this user."""
        now = time.time() if now is None else now
        with self._lock, self._sessionmaker() as s:
            self._lock_pool(s)
            rows = self._user_block(s, user_id)
            if not rows or any(
                allocated_at is not None and allocated_at > now - RECENT_ALLOCATION_SECONDS
                for _, allocated_at in rows
            ):
                return 0
            count = self._release_block(s, user_id, [port for port, _ in rows], now=now)
            s.commit()
            return count

    def _release_block(self, s: Session, user_id: str, ports: list[int], *, now: float) -> int:
        if not ports:
            return 0
        result = s.execute(
            sa.update(SandboxPortPoolRow)
            .where(
                SandboxPortPoolRow.host_id == self._host_id,
                SandboxPortPoolRow.user_id == user_id,
                SandboxPortPoolRow.host_port.in_(ports),
            )
            .values(user_id=None, allocated_at=None, released_at=now)
        )
        s.execute(
            sa.delete(AppDevPortLeaseRow).where(
                AppDevPortLeaseRow.host_id == self._host_id,
                AppDevPortLeaseRow.runtime_user_id == user_id,
                AppDevPortLeaseRow.host_port.in_(ports),
            )
        )
        return db.rowcount(result)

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

    def _user_block(self, s: Session, user_id: str) -> list[tuple[int, float | None]]:
        return [
            (int(port), allocated_at) for port, allocated_at in s.execute(
                sa.select(SandboxPortPoolRow.host_port, SandboxPortPoolRow.allocated_at).where(
                    SandboxPortPoolRow.host_id == self._host_id,
                    SandboxPortPoolRow.user_id == user_id,
                ).order_by(SandboxPortPoolRow.host_port)
            )
        ]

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
