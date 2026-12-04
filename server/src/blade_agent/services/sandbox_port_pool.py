"""sandbox 主机端口池——SQLAlchemy ORM，双 SQLite/PG。

端口是宿主机物理资源（分配时对本机做真实 bind() 探测），用户已拍板进 PG 并按
``host_id`` 分区（多实例部署时各机互不可见；单机部署 host_id 恒定，等价于原语义）。
见 docs/specs/260710-host-pg-migration/04-payload日志与端口池.md §2。
"""

from __future__ import annotations

import os
import socket
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.orm import Session

from blade_agent.host import db
from blade_agent.host.db import get_host_id  # noqa: F401 — re-export，见 host/db.py 的说明
from blade_agent.host.db_models import (
    AppDevPortLeaseRow,
    SandboxPortPoolRow,
)

HOST_PORT_START = 21000
HOST_PORT_END = 25000
DEFAULT_USER_BLOCK_SIZE = 2
RECENT_ALLOCATION_SECONDS = 10 * 60
RENEW_AFTER_SECONDS = RECENT_ALLOCATION_SECONDS / 2
_MIN_PORT = 1024
_MAX_PORT = 65535


def configured_port_pool_settings() -> tuple[int, int, int]:
    """Read optional env overrides for port range and per-user block size."""
    raw_start = os.environ.get("BLADE_SANDBOX_PORT_POOL_START", "").strip()
    raw_end = os.environ.get("BLADE_SANDBOX_PORT_POOL_END", "").strip()
    raw_size = os.environ.get("BLADE_SANDBOX_USER_PORT_BLOCK_SIZE", "").strip()
    start = int(raw_start) if raw_start else HOST_PORT_START
    end = int(raw_end) if raw_end else HOST_PORT_END
    block_size = int(raw_size) if raw_size else DEFAULT_USER_BLOCK_SIZE
    if not (_MIN_PORT <= start <= end <= _MAX_PORT):
        raise ValueError(f"invalid sandbox port pool range {start}-{end}")
    if not (1 <= block_size <= (end - start + 1)):
        raise ValueError(f"invalid user_block_size {block_size} for range {start}-{end}")
    return start, end, block_size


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
        user_block_size: int = DEFAULT_USER_BLOCK_SIZE,
    ) -> None:
        if host_port_end < host_port_start:
            raise ValueError("host_port_end must be greater than or equal to host_port_start")
        if user_block_size < 1 or user_block_size > (host_port_end - host_port_start + 1):
            raise ValueError("user_block_size must fit within the configured port range")
        self._db_path = db_path
        self.lock_root = db_path.parent
        self._host_port_start = host_port_start
        self._host_port_end = host_port_end
        self._user_block_size = user_block_size
        self._host_id = get_host_id()
        self._lock = threading.Lock()

        if conn is not None:
            self._sessionmaker = db.sessionmaker_for_connection(conn)
        else:
            self._sessionmaker = db.get_sessionmaker(db_path)

        self._ensure_prefilled()


    _LEGACY_REBUILDS = (
        (
            "sandbox_port_pool",
            "host_port INTEGER NOT NULL",
            "user_id TEXT, allocated_at REAL, released_at REAL",
            ("user_id", "allocated_at", "released_at"),
        ),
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


    def _lock_pool(self, s: Session) -> None:
        if db.is_postgresql(s):
            s.execute(sa.text("SELECT pg_advisory_xact_lock(:k)"), {"k": db.PG_PORT_POOL_LOCK_KEY})

    def ensure_user_block(
        self,
        user_id: str,
        unavailable_host_ports: set[int] | None = None,
        *,
        renew: bool = False,
        allocate: bool = True,
    ) -> list[PortBinding]:
        """Return a user's block and renew its grace period. Allocate only if requested."""
        user_id = user_id.strip()
        if not user_id:
            raise ValueError("user_id is required")
        if not allocate:
            # Ordinary sandbox preparation must not queue behind cold allocations.
            with self._sessionmaker() as s:
                rows = self._user_block(s, user_id)
            cutoff = time.time() - RENEW_AFTER_SECONDS
            if not rows or (
                not renew and all(ts is not None and ts > cutoff for _, ts in rows)
            ):
                return [PortBinding(port, port) for port, _ in rows]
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
                    block_rows = self._user_block(s, user_id, lock_rows=True)
                    if not block_rows:
                        if not allocate:
                            return []
                        s.rollback()
                        self._lock_pool(s)
                        block_rows = self._user_block(s, user_id, lock_rows=True)
                    block = [port for port, _ in block_rows]
                    if not block:
                        unavailable = (
                            unavailable_host_ports
                            if unavailable_host_ports is not None
                            else set()
                        )
                        ports = _first_contiguous_block_with_probe(
                            self._free_candidates(s), self._user_block_size, unavailable
                        )
                        if ports is None:
                            raise SandboxPortPoolExhausted(
                                "端口池已耗尽，无法为用户分配连续 "
                                f"{self._user_block_size} 个端口"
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
                            s.rollback()
                            continue
                        s.commit()
                        block = ports
                    else:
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
        """Release a user's block on this host after their persistent containers are deleted."""
        with self._lock, self._sessionmaker() as s:
            self._lock_pool(s)
            ports = [port for port, _ in self._user_block(s, user_id, lock_rows=True)]
            count = self._release_block(s, user_id, ports, now=time.time())
            s.commit()
            return count

    def release_user_block_all_hosts(self, user_id: str) -> int:
        """Release a permanently retired user's port blocks across every host_id partition."""
        user_id = user_id.strip()
        if not user_id:
            return 0
        now = time.time()
        with self._lock, self._sessionmaker() as s:
            self._lock_pool(s)
            query = sa.select(
                SandboxPortPoolRow.host_id,
                SandboxPortPoolRow.host_port,
            ).where(SandboxPortPoolRow.user_id == user_id)
            if db.is_postgresql(s):
                query = query.with_for_update()
            rows = list(s.execute(query).all())
            if not rows:
                return 0
            by_host: dict[str, list[int]] = {}
            for host_id, host_port in rows:
                by_host.setdefault(str(host_id), []).append(int(host_port))
            total = 0
            for host_id, ports in by_host.items():
                result = s.execute(
                    sa.update(SandboxPortPoolRow)
                    .where(
                        SandboxPortPoolRow.host_id == host_id,
                        SandboxPortPoolRow.user_id == user_id,
                        SandboxPortPoolRow.host_port.in_(ports),
                    )
                    .values(user_id=None, allocated_at=None, released_at=now)
                )
                s.execute(
                    sa.delete(AppDevPortLeaseRow).where(
                        AppDevPortLeaseRow.host_id == host_id,
                        AppDevPortLeaseRow.runtime_user_id == user_id,
                        AppDevPortLeaseRow.host_port.in_(ports),
                    )
                )
                total += db.rowcount(result)
            s.commit()
            return total

    def stale_user_ids(
        self, *, now: float | None = None, idle_seconds: float | None = None
    ) -> set[str]:
        """Get candidates; callers must verify sandbox absence under each user lock."""
        grace = (
            RECENT_ALLOCATION_SECONDS
            if idle_seconds is None
            else max(float(idle_seconds), float(RECENT_ALLOCATION_SECONDS))
        )
        cutoff = (time.time() if now is None else now) - grace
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

    def release_if_stale(
        self, user_id: str, *, now: float | None = None, idle_seconds: float | None = None
    ) -> int:
        """Recheck the grace period after the caller has locked this user."""
        now = time.time() if now is None else now
        grace = (
            RECENT_ALLOCATION_SECONDS
            if idle_seconds is None
            else max(float(idle_seconds), float(RECENT_ALLOCATION_SECONDS))
        )
        with self._lock, self._sessionmaker() as s:
            self._lock_pool(s)
            rows = self._user_block(s, user_id, lock_rows=True)
            if not rows or any(
                allocated_at is not None and allocated_at > now - grace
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

    def _user_block(self, s: Session, user_id: str, *, lock_rows: bool = False) -> list[tuple[int, float | None]]:
        query = sa.select(SandboxPortPoolRow.host_port, SandboxPortPoolRow.allocated_at).where(
            SandboxPortPoolRow.host_id == self._host_id,
            SandboxPortPoolRow.user_id == user_id,
        ).order_by(SandboxPortPoolRow.host_port)
        if lock_rows:
            query = query.with_for_update()
        return [(int(port), allocated_at) for port, allocated_at in s.execute(query)]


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
