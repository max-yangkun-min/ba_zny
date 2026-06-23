from __future__ import annotations

from pathlib import Path
import sqlite3

import pytest

from blade_agent.host.sqlite_utils import connect_sqlite


class _FakeConnection:
    def __init__(self, *, fail_on: str | None = None) -> None:
        self.fail_on = fail_on
        self.closed = False
        self.executed: list[str] = []
        self.row_factory = None

    def execute(self, sql: str) -> None:
        self.executed.append(sql)
        if sql == self.fail_on:
            raise RuntimeError("pragma failed")

    def close(self) -> None:
        self.closed = True


def test_connect_sqlite_closes_connection_when_pragma_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    conn = _FakeConnection(fail_on="PRAGMA journal_mode=WAL")
    monkeypatch.setattr(sqlite3, "connect", lambda *args, **kwargs: conn)

    with pytest.raises(RuntimeError, match="pragma failed"):
        connect_sqlite(
            Path("store.sqlite"),
            pragmas=("PRAGMA journal_mode=WAL", "PRAGMA busy_timeout=5000"),
        )

    assert conn.closed is True
    assert conn.executed == ["PRAGMA journal_mode=WAL"]


def test_connect_sqlite_returns_initialized_connection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    conn = _FakeConnection()
    monkeypatch.setattr(sqlite3, "connect", lambda *args, **kwargs: conn)

    returned = connect_sqlite(
        Path("store.sqlite"),
        row_factory=sqlite3.Row,
        pragmas=("PRAGMA busy_timeout=5000",),
    )

    assert returned is conn
    assert conn.closed is False
    assert conn.row_factory is sqlite3.Row
    assert conn.executed == ["PRAGMA busy_timeout=5000"]
