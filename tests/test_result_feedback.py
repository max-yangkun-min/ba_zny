from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.host import db
from blade_agent.host.sessions import SessionIndex, SessionStatus
from blade_agent.server.routes import sessions as sessions_routes


def test_result_feedback_upsert_is_user_scoped_and_deleted_with_session(
    tmp_path: Path,
) -> None:
    index = SessionIndex(tmp_path / "workspace")
    index.create("session-1", "demo", user_id="owner")
    index.update_status("session-1", SessionStatus.COMPLETED)
    assert index.set_result_feedback_eligibility("session-1", "assistant-1")

    first = index.upsert_result_feedback(
        user_id="owner",
        session_id="session-1",
        assistant_entry_id="assistant-1",
        surface="chat",
        project_id=None,
        helpful=False,
        reason="incomplete",
    )
    assert first is not None
    updated = index.upsert_result_feedback(
        user_id="owner",
        session_id="session-1",
        assistant_entry_id="assistant-1",
        surface="chat",
        project_id=None,
        helpful=True,
        reason=None,
    )
    assert updated is not None
    index.upsert_result_feedback(
        user_id="other-user",
        session_id="session-1",
        assistant_entry_id="assistant-1",
        surface="chat",
        project_id=None,
        helpful=False,
        reason="not_solved",
    )

    owner_rows = index.list_result_feedback("session-1", "owner")
    assert len(owner_rows) == 1
    assert owner_rows[0].helpful is True
    assert owner_rows[0].reason is None
    assert owner_rows[0].created_at == first.created_at
    assert updated.updated_at >= first.updated_at
    assert len(index.list_result_feedback("session-1", "other-user")) == 1

    assert index.delete("session-1") is True
    assert index.list_result_feedback("session-1", "owner") == []
    assert index.list_result_feedback("session-1", "other-user") == []


def test_result_feedback_rechecks_eligibility_after_stale_completed_read(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    index = SessionIndex(workspace)
    feedback_writer = SessionIndex(workspace)
    index.create("session-1", "demo", user_id="owner")
    index.update_status("session-1", SessionStatus.COMPLETED)
    assert index.set_result_feedback_eligibility("session-1", "assistant-1")

    # This is the stale preflight snapshot the old route used to trust. A new
    # user turn invalidates eligibility before the feedback transaction starts.
    stale_session = index.get("session-1")
    assert stale_session is not None
    assert stale_session.status == SessionStatus.COMPLETED
    index.update_status("session-1", SessionStatus.RUNNING)

    # A separate index instance proves correctness comes from the conditional DB
    # write rather than this process's in-memory SessionIndex lock.
    result = feedback_writer.upsert_result_feedback(
        user_id="owner",
        session_id="session-1",
        assistant_entry_id="assistant-1",
        surface="chat",
        project_id=None,
        helpful=True,
        reason=None,
    )

    assert result is None
    assert index.list_result_feedback("session-1", "owner") == []


def test_result_feedback_writes_share_session_transaction_lock(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    index = SessionIndex(tmp_path / "workspace")
    index.create("session-1", "demo", user_id="owner")
    locked_session_ids: list[str] = []
    monkeypatch.setattr(
        db,
        "lock_session_transaction",
        lambda _session, session_id: locked_session_ids.append(session_id),
    )

    index.update_status("session-1", SessionStatus.COMPLETED)
    assert index.set_result_feedback_eligibility("session-1", "assistant-1")
    assert index.upsert_result_feedback(
        user_id="owner",
        session_id="session-1",
        assistant_entry_id="assistant-1",
        surface="chat",
        project_id=None,
        helpful=True,
        reason=None,
    ) is not None
    index.update_status("session-1", SessionStatus.RUNNING)

    assert locked_session_ids == ["session-1", "session-1", "session-1"]


class _FeedbackIndex:
    def __init__(self, *, eligible: bool = True) -> None:
        self.eligible = eligible
        self.upsert_kwargs: dict[str, object] | None = None

    def upsert_result_feedback(self, **kwargs):
        self.upsert_kwargs = kwargs
        if not self.eligible:
            return None
        now = datetime.now(UTC)
        return SimpleNamespace(created_at=now, updated_at=now, **kwargs)


def _feedback_engine(*, eligible: bool = True):
    session = SimpleNamespace(
        id="session-1",
        user_id="owner",
        shared=True,
        status=SessionStatus.COMPLETED,
        solution_id="app-dev",
    )
    index = _FeedbackIndex(eligible=eligible)
    manager = SimpleNamespace(
        index=index,
    )
    engine = SimpleNamespace(
        get_session=lambda session_id: session if session_id == "session-1" else None,
        session_manager=manager,
    )
    return engine, index


def test_put_result_feedback_validates_owner_and_derives_factory_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine, index = _feedback_engine()
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions_routes,
        "get_agent_board_store_optional",
        lambda: SimpleNamespace(
            get_by_session=lambda _session_id: SimpleNamespace(id=42)
        ),
    )

    result = sessions_routes.put_result_feedback(
        "session-1",
        "assistant-1",
        sessions_routes.ResultFeedbackRequest(helpful=False, reason="inaccurate"),
        "owner",
    )

    assert result["surface"] == "software_factory"
    assert result["project_id"] == "42"
    assert index.upsert_kwargs == {
        "user_id": "owner",
        "session_id": "session-1",
        "assistant_entry_id": "assistant-1",
        "surface": "software_factory",
        "project_id": "42",
        "helpful": False,
        "reason": "inaccurate",
    }

    with pytest.raises(HTTPException) as viewer_error:
        sessions_routes.put_result_feedback(
            "session-1",
            "assistant-1",
            sessions_routes.ResultFeedbackRequest(helpful=True),
            "viewer",
        )
    assert viewer_error.value.status_code == 403


def test_put_result_feedback_rejects_ineligible_latest_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine, _index = _feedback_engine(eligible=False)
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)

    with pytest.raises(HTTPException) as error:
        sessions_routes.put_result_feedback(
            "session-1",
            "assistant-1",
            sessions_routes.ResultFeedbackRequest(helpful=True),
            "owner",
        )
    assert error.value.status_code == 409
