from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from blade_agent.services.sandbox_port_pool import (
    PortBinding,
    SandboxPortPool,
    SandboxPortPoolExhausted,
    _detect_unavailable_host_ports,
)


def _pool(tmp_path: Path, *, host_start: int = 30000, host_end: int = 30009) -> SandboxPortPool:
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


def _allocate(pool: SandboxPortPool, session_id: str, *, count: int) -> list[PortBinding]:
    return pool.allocate(session_id, count=count, unavailable_host_ports=set())


def test_initializes_full_configured_pool(tmp_path: Path) -> None:
    db_path = tmp_path / "sessions.db"

    _pool(tmp_path, host_start=30000, host_end=30004)

    conn = sqlite3.connect(str(db_path))
    try:
        count = conn.execute("SELECT COUNT(*) FROM sandbox_port_pool").fetchone()
    finally:
        conn.close()
    assert count == (5,)


def test_allocate_assigns_host_ports_and_fixed_container_ports(tmp_path: Path) -> None:
    pool = _pool(tmp_path)

    bindings = _allocate(pool, "session-a", count=5)

    assert [(b.host_port, b.container_port) for b in bindings] == [
        (30000, 5000),
        (30001, 5001),
        (30002, 5002),
        (30003, 5003),
        (30004, 5004),
    ]


def test_allocate_skips_unavailable_host_ports(tmp_path: Path) -> None:
    pool = _pool(tmp_path, host_end=30012)

    bindings = pool.allocate(
        "session-a",
        count=5,
        unavailable_host_ports={30000, 30001, 30005},
    )

    assert [(b.host_port, b.container_port) for b in bindings] == [
        (30006, 5000),
        (30007, 5001),
        (30008, 5002),
        (30009, 5003),
        (30010, 5004),
    ]


def test_detect_unavailable_ports_ignores_ipv6_when_loopback_unavailable(monkeypatch) -> None:
    calls: list[tuple[int, object]] = []

    def fake_can_bind_port(port: int, family: object) -> bool:
        calls.append((port, family))
        return family.name == "AF_INET"

    monkeypatch.setattr("blade_agent.services.sandbox_port_pool.socket.has_ipv6", True)
    monkeypatch.setattr(
        "blade_agent.services.sandbox_port_pool._can_bind_port",
        fake_can_bind_port,
    )

    assert _detect_unavailable_host_ports(30000, 30001) == set()
    assert [port for port, _family in calls] == [0, 30000, 30001]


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

    assert _can_bind_port(30000, socket.AF_INET)
    assert _can_bind_port(30000, socket.AF_INET6)
    assert seen_hosts == ["0.0.0.0", "::"]


def test_release_returns_ports_to_pool(tmp_path: Path) -> None:
    db_path = tmp_path / "sessions.db"
    pool = _pool(tmp_path)
    _allocate(pool, "session-a", count=5)

    released = pool.release("session-a")

    assert released == 5
    assert _active_rows(db_path) == []
    assert [(b.host_port, b.container_port) for b in _allocate(pool, "session-b", count=5)] == [
        (30000, 5000),
        (30001, 5001),
        (30002, 5002),
        (30003, 5003),
        (30004, 5004),
    ]


def test_repeated_allocate_for_same_session_is_idempotent(tmp_path: Path) -> None:
    db_path = tmp_path / "sessions.db"
    pool = _pool(tmp_path)

    first = _allocate(pool, "session-a", count=5)
    second = _allocate(pool, "session-a", count=5)

    assert second == first
    assert _active_rows(db_path) == [
        (30000, "session-a", 5000),
        (30001, "session-a", 5001),
        (30002, "session-a", 5002),
        (30003, "session-a", 5003),
        (30004, "session-a", 5004),
    ]


def test_allocate_raises_when_pool_is_exhausted(tmp_path: Path) -> None:
    pool = _pool(tmp_path, host_start=30000, host_end=30004)
    _allocate(pool, "session-a", count=5)

    with pytest.raises(SandboxPortPoolExhausted):
        _allocate(pool, "session-b", count=1)


def test_reconcile_releases_stale_sessions(tmp_path: Path) -> None:
    db_path = tmp_path / "sessions.db"
    pool = _pool(tmp_path)
    _allocate(pool, "alive", count=3)
    _allocate(pool, "stale", count=2)

    released = pool.reconcile({"alive"})

    assert released == 2
    assert _active_rows(db_path) == [
        (30000, "alive", 5000),
        (30001, "alive", 5001),
        (30002, "alive", 5002),
    ]
