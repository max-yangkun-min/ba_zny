from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from blade_agent.host.sessions import SessionStatus
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import sessions as sessions_routes


def _session(session_id: str, *, user_id: str, status: SessionStatus, updated_at: datetime):
    return SimpleNamespace(
        id=session_id,
        intent=f"intent-{session_id}",
        user_id=user_id,
        status=status,
        created_at=updated_at,
        updated_at=updated_at,
    )


def _auth(user_id: str, *, admin: bool = False) -> AuthenticatedUser:
    return AuthenticatedUser(
        user_id=user_id,
        username=user_id,
        avatar_url=None,
        claims={"email": "admin@example.com"} if admin else {},
    )


@pytest.mark.asyncio
async def test_console_route_reuses_count_and_list_and_derives_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    now = datetime.now(timezone.utc)
    sessions = [
        _session("live", user_id="u1", status=SessionStatus.RUNNING, updated_at=now),
        _session("stale", user_id="u1", status=SessionStatus.RUNNING, updated_at=now),
        _session("done", user_id="u1", status=SessionStatus.COMPLETED, updated_at=now),
    ]
    calls: list[tuple[str, dict[str, object]]] = []
    engine = SimpleNamespace(
        count_console_sessions=lambda **kwargs: calls.append(("count", kwargs)) or len(sessions),
        list_console_sessions=lambda **kwargs: calls.append(("list", kwargs)) or sessions,
        running_chat_session_ids=AsyncMock(return_value={"live"}),
    )
    link = SimpleNamespace(session_id="live", session_type="coding", board_task_id=7)
    board_store = SimpleNamespace(
        list_session_links=lambda _session_ids: [link],
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store_optional", lambda: board_store)
    monkeypatch.setattr(sessions_routes, "get_session_runtime_index", lambda: SimpleNamespace(list_by_session_ids=lambda _ids: []))
    monkeypatch.setattr(sessions_routes, "_console_is_admin", lambda _auth: False)

    payload = await sessions_routes.list_console_sessions(
        auth=_auth("u1"), run_state=None, target_user_id=None, limit=10, offset=0
    )

    assert [item["run_state"] for item in payload["items"]] == ["live", "stale", "completed"]
    assert payload["items"][0]["source"] == "board_task"
    assert payload["items"][1]["source"] == "chat"
    assert payload["items"][0]["elapsed_seconds"] >= 0
    assert payload["total"] == 3
    assert calls[0][0] == "count"
    assert calls[1][0] == "list"
    assert calls[0][1]["user_id"] == calls[1][1]["user_id"] == "u1"
    assert calls[1][1]["limit"] == 10
    assert calls[1][1]["offset"] == 0


@pytest.mark.asyncio
async def test_console_route_filters_derived_state_and_rejects_cross_user(monkeypatch: pytest.MonkeyPatch) -> None:
    now = datetime.now(timezone.utc)
    sessions = [_session("one", user_id="u1", status=SessionStatus.RUNNING, updated_at=now)]
    engine = SimpleNamespace(
        count_console_sessions=lambda **_kwargs: 1,
        list_console_sessions=lambda **_kwargs: sessions,
        running_chat_session_ids=AsyncMock(return_value=set()),
    )
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store_optional", lambda: None)
    monkeypatch.setattr(sessions_routes, "get_session_runtime_index", lambda: SimpleNamespace(list_by_session_ids=lambda _ids: []))
    monkeypatch.setattr(sessions_routes, "_console_is_admin", lambda _auth: False)

    payload = await sessions_routes.list_console_sessions(
        auth=_auth("u1"), run_state="stale", target_user_id=None, limit=10, offset=0
    )
    assert payload["total"] == 1
    assert payload["items"][0]["run_state"] == "stale"
    assert "user_id" not in payload["items"][0]

    with pytest.raises(HTTPException) as exc_info:
        await sessions_routes.list_console_sessions(
            auth=_auth("u1"), run_state=None, target_user_id="u2", limit=20, offset=0
        )
    assert exc_info.value.status_code == 403


@pytest.mark.asyncio
async def test_console_admin_includes_display_name_and_searches_user_fields(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = datetime.now(timezone.utc)
    sessions = [_session("one", user_id="u1", status=SessionStatus.COMPLETED, updated_at=now)]
    engine = SimpleNamespace(
        count_console_sessions=lambda **_kwargs: 1,
        list_console_sessions=lambda **_kwargs: sessions,
        running_chat_session_ids=AsyncMock(return_value=set()),
    )
    user = SimpleNamespace(id="u1", username="handle-1", display_name="张三")
    user_db = SimpleNamespace(list_users=lambda: [user])
    monkeypatch.setattr(sessions_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions_routes, "get_user_db", lambda: user_db)
    monkeypatch.setattr(sessions_routes, "get_agent_board_store_optional", lambda: None)
    monkeypatch.setattr(sessions_routes, "get_session_runtime_index", lambda: SimpleNamespace(list_by_session_ids=lambda _ids: []))
    monkeypatch.setattr(sessions_routes, "_console_is_admin", lambda _auth: True)

    payload = await sessions_routes.list_console_sessions(
        auth=_auth("admin", admin=True), q="张三", target_user_id="all", limit=10, offset=0
    )

    assert payload["items"][0]["user_id"] == "u1"
    assert payload["items"][0]["username"] == "handle-1"
    assert payload["items"][0]["display_name"] == "张三"
