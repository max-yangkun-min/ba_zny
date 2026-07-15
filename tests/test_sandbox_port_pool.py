from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from blade_agent.services.sandbox_port_pool import (
    DEFAULT_USER_BLOCK_SIZE,
    SandboxPortPool,
    SandboxPortPoolExhausted,
)


@pytest.fixture(autouse=True)
def assume_test_ports_are_available(monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.services import sandbox_port_pool

    monkeypatch.setattr(sandbox_port_pool, "_can_bind_port", lambda _port, _family: True)


def _pool(tmp_path: Path, *, users: int = 2) -> SandboxPortPool:
    return SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=21000,
        host_port_end=21000 + DEFAULT_USER_BLOCK_SIZE * users - 1,
    )


def _session(db_path: Path, session_id: str, user_id: str) -> None:
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            """
            INSERT INTO sessions
                (id, intent, status, created_at, updated_at, user_id, is_pinned, last_sequence)
            VALUES (?, '', 'created', '2026-01-01', '2026-01-01', ?, 0, 0)
            """,
            (session_id, user_id),
        )
        conn.commit()
    finally:
        conn.close()


def test_sessions_of_same_user_lease_distinct_ports_from_one_block(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    _session(tmp_path / "sessions.db", "s1", "u1")
    _session(tmp_path / "sessions.db", "s2", "u1")

    first = pool.allocate("s1", unavailable_host_ports=set())
    second = pool.allocate("s2", unavailable_host_ports=set())

    assert set(first).isdisjoint(second)
    block = pool.list_user_block("u1")
    assert len(block) == DEFAULT_USER_BLOCK_SIZE
    assert first == pool.list_by_session("s1")
    assert second == pool.list_by_session("s2")


def test_user_block_skips_an_occupied_port(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from blade_agent.services import sandbox_port_pool

    start = 21000
    occupied = start + 5
    monkeypatch.setattr(
        sandbox_port_pool,
        "_can_bind_port",
        lambda port, _family: port != occupied,
    )
    pool = SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=start,
        host_port_end=start + DEFAULT_USER_BLOCK_SIZE * 2 - 1,
    )

    block = pool.ensure_user_block("u1")

    assert [binding.host_port for binding in block] == list(
        range(occupied + 1, occupied + 1 + DEFAULT_USER_BLOCK_SIZE)
    )


def test_warmup_can_reserve_user_block_before_first_session(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    first = pool.ensure_user_block("u1", unavailable_host_ports=set())
    second = pool.ensure_user_block("u1", unavailable_host_ports=set())

    assert first == second
    assert len(first) == DEFAULT_USER_BLOCK_SIZE


def test_warmup_reuses_cached_user_block_without_opening_database(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    pool = _pool(tmp_path)
    first = pool.ensure_user_block("u1", unavailable_host_ports=set())

    def fail_sessionmaker():
        raise AssertionError("cached block should not open a database session")

    monkeypatch.setattr(pool, "_sessionmaker", fail_sessionmaker)

    assert pool.ensure_user_block("u1") == first


def test_release_returns_only_session_lease_to_same_user_block(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    _session(tmp_path / "sessions.db", "s1", "u1")
    _session(tmp_path / "sessions.db", "s2", "u1")
    first = pool.allocate("s1", unavailable_host_ports=set())
    pool.allocate("s2", unavailable_host_ports=set())

    assert pool.release("s1") == len(first)
    assert pool.list_by_session("s1") == []
    assert len(pool.list_user_block("u1")) == DEFAULT_USER_BLOCK_SIZE


def test_reconcile_clears_stale_session_lease_but_keeps_user_block(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    _session(tmp_path / "sessions.db", "s1", "u1")
    leased = pool.allocate("s1", unavailable_host_ports=set())
    conn = sqlite3.connect(tmp_path / "sessions.db")
    try:
        conn.execute("DELETE FROM sessions WHERE id = ?", ("s1",))
        conn.commit()
    finally:
        conn.close()

    assert pool.reconcile() == len(leased)
    assert pool.list_by_session("s1") == []
    assert len(pool.list_user_block("u1")) == DEFAULT_USER_BLOCK_SIZE


def test_different_users_receive_different_blocks(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    _session(tmp_path / "sessions.db", "s1", "u1")
    _session(tmp_path / "sessions.db", "s2", "u2")
    pool.allocate("s1", unavailable_host_ports=set())
    pool.allocate("s2", unavailable_host_ports=set())

    assert set(pool.list_user_block("u1")).isdisjoint(pool.list_user_block("u2"))


def test_user_block_exhaustion_is_explicit(tmp_path: Path) -> None:
    pool = _pool(tmp_path, users=1)
    for index in range(DEFAULT_USER_BLOCK_SIZE // 3):
        sid = f"s{index}"
        _session(tmp_path / "sessions.db", sid, "u1")
        pool.allocate(sid, unavailable_host_ports=set())
    _session(tmp_path / "sessions.db", "overflow", "u1")

    with pytest.raises(SandboxPortPoolExhausted, match="用户端口块已耗尽"):
        pool.allocate("overflow", unavailable_host_ports=set())


def test_allocate_is_idempotent_per_session(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    _session(tmp_path / "sessions.db", "s1", "u1")
    first = pool.allocate("s1", unavailable_host_ports=set())
    assert pool.allocate("s1", unavailable_host_ports=set()) == first


def test_session_without_user_is_rejected(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    _session(tmp_path / "sessions.db", "s1", "")
    with pytest.raises(Exception, match="has no user_id"):
        pool.allocate("s1", unavailable_host_ports=set())
