from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.server.routes.sessions import _get_readable_session, _session_to_dict


class _FakeEngine:
    def __init__(self, session) -> None:
        self._session = session

    def get_session(self, session_id: str):
        if session_id != "session-1":
            return None
        return self._session


def test_get_readable_session_allows_owner() -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False)

    readable = _get_readable_session(_FakeEngine(session), "session-1", "user-1")

    assert readable is session


def test_get_readable_session_allows_shared_viewer() -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=True)

    readable = _get_readable_session(_FakeEngine(session), "session-1", "user-2")

    assert readable is session


def test_get_readable_session_rejects_private_viewer() -> None:
    session = SimpleNamespace(id="session-1", user_id="user-1", shared=False)

    with pytest.raises(HTTPException, match="Access denied") as exc_info:
        _get_readable_session(_FakeEngine(session), "session-1", "user-2")

    assert exc_info.value.status_code == 403


def test_session_to_dict_hides_owner_user_id_from_shared_viewer() -> None:
    session = SimpleNamespace(
        id="session-1",
        intent="shared",
        status=SimpleNamespace(value="created"),
        created_at="2026-04-10T00:00:00Z",
        updated_at="2026-04-10T00:00:00Z",
        plan_summary=None,
        user_id="user-1",
        template_id="default",
        shared=True,
    )

    payload = _session_to_dict(session, "user-2")

    assert payload["viewer_role"] == "viewer"
    assert payload["user_id"] is None
