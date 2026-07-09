from __future__ import annotations

from datetime import datetime, timezone

from blade_agent.host._engine_compaction import resolve_compaction_ratio
from blade_agent.host.sessions import SessionInfo, SessionStatus


def _session_info(*, compaction_ratio: float | None) -> SessionInfo:
    now = datetime.now(timezone.utc)
    return SessionInfo(
        id="session-1",
        intent="test",
        status=SessionStatus.CREATED,
        created_at=now,
        updated_at=now,
        compaction_ratio=compaction_ratio,
    )


def test_run_override_takes_precedence_over_session_and_global_ratio() -> None:
    result = resolve_compaction_ratio(
        run_override=0.25,
        session_info=_session_info(compaction_ratio=0.5),
        global_ratio=0.75,
    )

    assert result == 0.25


def test_session_ratio_takes_precedence_over_global_when_run_override_is_none() -> None:
    result = resolve_compaction_ratio(
        run_override=None,
        session_info=_session_info(compaction_ratio=0.5),
        global_ratio=0.75,
    )

    assert result == 0.5


def test_global_ratio_is_used_when_run_override_and_session_ratio_are_none() -> None:
    result = resolve_compaction_ratio(
        run_override=None,
        session_info=_session_info(compaction_ratio=None),
        global_ratio=0.75,
    )

    assert result == 0.75


def test_zero_run_override_takes_precedence_over_session_and_global_ratio() -> None:
    result = resolve_compaction_ratio(
        run_override=0,
        session_info=_session_info(compaction_ratio=0.5),
        global_ratio=0.75,
    )

    assert result == 0


def test_zero_session_ratio_takes_precedence_over_global_when_run_override_is_none() -> None:
    result = resolve_compaction_ratio(
        run_override=None,
        session_info=_session_info(compaction_ratio=0),
        global_ratio=0.75,
    )

    assert result == 0


def test_global_ratio_is_used_when_session_info_is_none() -> None:
    result = resolve_compaction_ratio(
        run_override=None,
        session_info=None,
        global_ratio=0.75,
    )

    assert result == 0.75
