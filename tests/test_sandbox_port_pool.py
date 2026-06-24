from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from blade_agent.services.sandbox_port_pool import (
    PortBinding,
    SandboxPortPool,
    SandboxPortPoolExhausted,
)


def _pool(tmp_path: Path, *, host_start: int = 21000, host_end: int = 21009) -> SandboxPortPool:
    return SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=host_start,
        host_port_end=host_end,
    )


def _active_rows(db_path: Path) -> list[tuple[int, str, int]]:
    conn = sqlite3.connect(str(db_path))
    try:
        return [
            (int(row[0]), str(row[1]), int(row[2]))
            for row in conn.execute(
                """
                SELECT host_port, session_id, container_port
                FROM sandbox_port_pool
                WHERE session_id IS NOT NULL
                ORDER BY host_port
                """
            ).fetchall()
        ]
    finally:
        conn.close()


def _create_sessions_table(db_path: Path, session_ids: list[str]) -> None:
    """在测试库中创建 sessions 表并插入指定会话。"""
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                last_sequence INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        for sid in session_ids:
            conn.execute(
                "INSERT OR IGNORE INTO sessions (id) VALUES (?)",
                (sid,),
            )
        conn.commit()
    finally:
        conn.close()


def _set_session_attrs(
    db_path: Path, session_id: str, *, is_pinned: int = 0, last_sequence: int = 0
) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            "UPDATE sessions SET is_pinned=?, last_sequence=? WHERE id=?",
            (is_pinned, last_sequence, session_id),
        )
        conn.commit()
    finally:
        conn.close()


def _allocate(pool: SandboxPortPool, session_id: str, *, count: int) -> list[PortBinding]:
    return pool.allocate(session_id, count=count, unavailable_host_ports=set())


def test_initializes_full_configured_pool(tmp_path: Path) -> None:
    db_path = tmp_path / "sessions.db"

    _pool(tmp_path, host_start=21000, host_end=21004)

    conn = sqlite3.connect(str(db_path))
    try:
        count = conn.execute("SELECT COUNT(*) FROM sandbox_port_pool").fetchone()
    finally:
        conn.close()
    assert count == (5,)


def test_allocate_same_port_mapping(tmp_path: Path) -> None:
    """同号映射：container_port == host_port。"""
    pool = _pool(tmp_path)

    bindings = _allocate(pool, "session-a", count=3)

    assert [(b.host_port, b.container_port) for b in bindings] == [
        (21000, 21000),
        (21001, 21001),
        (21002, 21002),
    ]


def test_allocate_skips_unavailable_host_ports(tmp_path: Path) -> None:
    pool = _pool(tmp_path, host_end=21012)

    # 21000, 21001 不可用 → 跳过；21002-21004 连续可用
    bindings = pool.allocate(
        "session-a",
        count=3,
        unavailable_host_ports={21000, 21001, 21005},
    )

    assert [(b.host_port, b.container_port) for b in bindings] == [
        (21002, 21002),
        (21003, 21003),
        (21004, 21004),
    ]


def test_allocate_only_uses_ports_in_range(tmp_path: Path) -> None:
    """确保 allocate 不会分配范围外的旧端口行。"""
    db_path = tmp_path / "sessions.db"
    pool = _pool(tmp_path, host_start=21000, host_end=21002)

    # 手动插入范围外的旧端口行
    conn = sqlite3.connect(str(db_path))
    conn.execute("INSERT OR IGNORE INTO sandbox_port_pool (host_port) VALUES (30000)")
    conn.execute("INSERT OR IGNORE INTO sandbox_port_pool (host_port) VALUES (30001)")
    conn.execute("INSERT OR IGNORE INTO sandbox_port_pool (host_port) VALUES (30002)")
    conn.commit()
    conn.close()

    # 先占满范围内端口
    _allocate(pool, "session-a", count=3)

    # 范围外端口不应被分配
    with pytest.raises(SandboxPortPoolExhausted):
        _allocate(pool, "session-b", count=1)


def test_release_returns_ports_to_pool(tmp_path: Path) -> None:
    db_path = tmp_path / "sessions.db"
    pool = _pool(tmp_path)
    _allocate(pool, "session-a", count=3)

    released = pool.release("session-a")

    assert released == 3
    assert _active_rows(db_path) == []
    assert [(b.host_port, b.container_port) for b in _allocate(pool, "session-b", count=3)] == [
        (21000, 21000),
        (21001, 21001),
        (21002, 21002),
    ]


def test_repeated_allocate_for_same_session_is_idempotent(tmp_path: Path) -> None:
    db_path = tmp_path / "sessions.db"
    pool = _pool(tmp_path)

    first = _allocate(pool, "session-a", count=3)
    second = _allocate(pool, "session-a", count=3)

    assert second == first
    assert _active_rows(db_path) == [
        (21000, "session-a", 21000),
        (21001, "session-a", 21001),
        (21002, "session-a", 21002),
    ]


def test_allocate_raises_when_pool_is_exhausted(tmp_path: Path) -> None:
    pool = _pool(tmp_path, host_start=21000, host_end=21002)
    _allocate(pool, "session-a", count=3)

    with pytest.raises(SandboxPortPoolExhausted):
        _allocate(pool, "session-b", count=1)


def test_reconcile_releases_deleted_sessions(tmp_path: Path) -> None:
    """reconcile 按 sessions 表存在性清理，不再按容器存活。"""
    db_path = tmp_path / "sessions.db"
    pool = _pool(tmp_path)
    _create_sessions_table(db_path, ["alive"])
    _allocate(pool, "alive", count=3)
    _allocate(pool, "deleted", count=2)

    released = pool.reconcile()

    assert released == 2
    assert _active_rows(db_path) == [
        (21000, "alive", 21000),
        (21001, "alive", 21001),
        (21002, "alive", 21002),
    ]


def test_reclaim_ports_by_last_sequence(tmp_path: Path) -> None:
    """端口耗尽时按 last_sequence ASC 回收未置顶会话。"""
    db_path = tmp_path / "sessions.db"
    pool = _pool(tmp_path, host_start=21000, host_end=21008)
    _create_sessions_table(db_path, ["light", "heavy", "pinned"])
    _set_session_attrs(db_path, "light", last_sequence=2)
    _set_session_attrs(db_path, "heavy", last_sequence=50)
    _set_session_attrs(db_path, "pinned", is_pinned=1, last_sequence=1)

    _allocate(pool, "light", count=3)
    _allocate(pool, "heavy", count=3)
    _allocate(pool, "pinned", count=3)

    freed = pool.reclaim_ports(needed=3)

    assert freed == 3
    # light 被回收（last_sequence 最小），heavy 和 pinned 保留
    remaining = _active_rows(db_path)
    remaining_sessions = {r[1] for r in remaining}
    assert "light" not in remaining_sessions
    assert "heavy" in remaining_sessions
    assert "pinned" in remaining_sessions


def test_reclaim_skips_pinned_sessions(tmp_path: Path) -> None:
    """即使 pinned 会话 last_sequence 最小，也不会被回收。"""
    db_path = tmp_path / "sessions.db"
    pool = _pool(tmp_path, host_start=21000, host_end=21005)
    _create_sessions_table(db_path, ["pinned", "unpinned"])
    _set_session_attrs(db_path, "pinned", is_pinned=1, last_sequence=1)
    _set_session_attrs(db_path, "unpinned", last_sequence=100)

    _allocate(pool, "pinned", count=3)
    _allocate(pool, "unpinned", count=3)

    freed = pool.reclaim_ports(needed=3)

    assert freed == 3
    remaining = _active_rows(db_path)
    remaining_sessions = {r[1] for r in remaining}
    assert "pinned" in remaining_sessions
    assert "unpinned" not in remaining_sessions


def test_port_probe_uses_all_interfaces(monkeypatch) -> None:
    import socket

    seen_hosts: list[str] = []

    class FakeSocket:
        def __init__(self, family, kind) -> None:
            self.family = family
            self.kind = kind

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb) -> None:
            return None

        def setsockopt(self, level, option, value) -> None:
            return None

        def bind(self, address) -> None:
            host, _port = address
            seen_hosts.append(host)

    monkeypatch.setattr("blade_agent.services.sandbox_port_pool.socket.socket", FakeSocket)

    from blade_agent.services.sandbox_port_pool import _can_bind_port

    assert _can_bind_port(21000, socket.AF_INET)
    assert _can_bind_port(21000, socket.AF_INET6)
    assert seen_hosts == ["0.0.0.0", "::"]
