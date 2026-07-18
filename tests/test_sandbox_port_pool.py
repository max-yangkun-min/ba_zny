from __future__ import annotations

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


def test_different_users_receive_different_blocks(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    pool.ensure_user_block("u1", unavailable_host_ports=set())
    pool.ensure_user_block("u2", unavailable_host_ports=set())

    assert set(pool.list_user_block("u1")).isdisjoint(pool.list_user_block("u2"))


def test_user_block_exhaustion_is_explicit(tmp_path: Path) -> None:
    pool = _pool(tmp_path, users=1)
    pool.ensure_user_block("u1", unavailable_host_ports=set())

    with pytest.raises(SandboxPortPoolExhausted, match="端口池已耗尽"):
        pool.ensure_user_block("u2", unavailable_host_ports=set())
