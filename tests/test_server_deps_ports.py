from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.server import deps
from blade_agent.server.routes import agent_board


class _FakeIndex:
    def __init__(self, user_id: str | None) -> None:
        self._user_id = user_id

    def get(self, session_id: str):
        assert session_id == "session-1"
        if self._user_id is None:
            return None
        return SimpleNamespace(user_id=self._user_id)


def _fake_engine(events: list[tuple[str, str]], user_id: str | None = "user-1"):
    runtime = SimpleNamespace(
        drop_cached_runtime=lambda session_id: events.append(("drop", session_id))
    )
    return SimpleNamespace(
        session_manager=SimpleNamespace(index=_FakeIndex(user_id)),
        _execution_runtime=runtime,
    )


class _FakePortPool:
    def __init__(self, events: list[tuple[str, str]], *, error: Exception | None = None) -> None:
        self._events = events
        self._error = error

    def ensure_user_block(self, user_id: str) -> None:
        self._events.append(("ensure", user_id))
        if self._error is not None:
            raise self._error


def test_ensure_session_user_ports_refreshes_runtime_after_ensuring_block() -> None:
    events: list[tuple[str, str]] = []

    deps._ensure_session_user_ports(_fake_engine(events), _FakePortPool(events), "session-1")

    assert events == [("ensure", "user-1"), ("drop", "session-1")]


def test_ensure_session_user_ports_ignores_missing_session() -> None:
    events: list[tuple[str, str]] = []

    deps._ensure_session_user_ports(
        _fake_engine(events, user_id=None), _FakePortPool(events), "session-1"
    )

    assert events == []


def test_ensure_session_user_ports_ignores_daemon_runtime(monkeypatch) -> None:
    events: list[tuple[str, str]] = []
    monkeypatch.setattr(
        deps,
        "_session_runtime_index",
        SimpleNamespace(
            get=lambda _session_id: SimpleNamespace(runtime_type="daemon")
        ),
    )

    deps._ensure_session_user_ports(
        _fake_engine(events), _FakePortPool(events), "session-1"
    )

    assert events == []


def test_ensure_session_user_ports_propagates_failure_without_dropping_runtime() -> None:
    events: list[tuple[str, str]] = []

    with pytest.raises(RuntimeError, match="端口池不可用"):
        deps._ensure_session_user_ports(
            _fake_engine(events),
            _FakePortPool(events, error=RuntimeError("端口池不可用")),
            "session-1",
        )

    assert events == [("ensure", "user-1")]


def test_agent_board_session_ensures_shared_user_ports(monkeypatch) -> None:
    events: list[tuple[str, str]] = []
    engine = _fake_engine(events)
    port_pool = _FakePortPool(events)
    monkeypatch.setattr(agent_board, "get_engine", lambda: engine)
    monkeypatch.setattr(agent_board, "get_sandbox_port_pool", lambda: port_pool)

    agent_board._ensure_user_sandbox_ports("session-1", Path("workspace/session-1"))

    assert events == [("ensure", "user-1")]
