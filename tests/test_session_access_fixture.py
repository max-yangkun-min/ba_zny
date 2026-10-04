"""Resource ACL matrix shared with Go, with explicit compatibility differences."""

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from blade_agent.server import socketio_handlers
from blade_agent.server.routes import payload_logs, session_extra_info, sessions_helpers

FIXTURE = json.loads(
    (Path(__file__).parents[1] / "ba/internal/runner/testdata/session_access.json").read_text()
)


def assert_access(call, allowed, denied_status):
    if allowed:
        assert call() is not None
    else:
        with pytest.raises(HTTPException) as exc:
            call()
        assert exc.value.status_code == denied_status
        assert exc.value.detail == ("Session not found" if denied_status == 404 else "Access denied")


@pytest.mark.asyncio
@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda case: case["name"])
async def test_resource_access_matrix(monkeypatch, case):
    viewer = FIXTURE["viewer"]
    session = SimpleNamespace(id="session01", user_id=case["owner"], shared=case["shared"]) if case["exists"] else None
    engine = SimpleNamespace(
        get_session=lambda _: session,
        _resolve_session_user_id=lambda _: case["owner"] if case["exists"] else None,
    )
    def member(*_):
        return case["member"]
    monkeypatch.setattr(sessions_helpers, "_is_session_project_member", member)
    monkeypatch.setattr(socketio_handlers, "_is_session_project_member", member)
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(session_extra_info, "get_engine", lambda: engine)
    monkeypatch.setattr(payload_logs, "get_engine", lambda: engine)
    expected = case["expected"]
    status = 403 if case["exists"] else 404
    assert_access(lambda: sessions_helpers._get_readable_session(engine, "session01", viewer), expected["detail_python"], status)
    assert_access(lambda: sessions_helpers._get_owned_session(engine, "session01", viewer), expected["write"], status)
    assert_access(lambda: session_extra_info._get_readable_session("session01", viewer), expected["extra"], status)
    assert_access(lambda: session_extra_info._get_owned_session("session01", viewer), expected["write"], status)
    if expected["payload"]:
        payload_logs._check_session_owner("session01", viewer)
    else:
        assert_access(lambda: payload_logs._check_session_owner("session01", viewer), False, 404)
    sio = SimpleNamespace(get_session=AsyncMock(return_value={"user_id": viewer}))
    level = await socketio_handlers._resolve_session_access_level(sio, "socket", "session01")
    assert level == ("owner" if expected["write"] else "viewer" if expected["detail_python"] else None)


@pytest.mark.asyncio
@pytest.mark.parametrize("identity", [None, {}, {"user_id": None}, {"user_id": 7}])
async def test_socket_unknown_identity_never_loads_session(monkeypatch, identity):
    def unexpected_engine():
        pytest.fail("unknown socket identity must not query session")
    monkeypatch.setattr(socketio_handlers, "get_engine", unexpected_engine)
    sio = SimpleNamespace(get_session=AsyncMock(return_value=identity))
    assert await socketio_handlers._resolve_session_access_level(sio, "socket", "session01") is None


@pytest.mark.asyncio
async def test_membership_validation_failure_never_grants_access(monkeypatch):
    session = SimpleNamespace(user_id="other", shared=False)
    engine = SimpleNamespace(get_session=lambda _: session)
    def unavailable(*_):
        raise RuntimeError("membership store unavailable")
    monkeypatch.setattr(sessions_helpers, "_is_session_project_member", unavailable)
    monkeypatch.setattr(socketio_handlers, "_is_session_project_member", unavailable)
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    with pytest.raises(RuntimeError, match="unavailable"):
        sessions_helpers._get_readable_session(engine, "session01", "viewer")
    sio = SimpleNamespace(get_session=AsyncMock(return_value={"user_id": "viewer"}))
    with pytest.raises(RuntimeError, match="unavailable"):
        await socketio_handlers._resolve_session_access_level(sio, "socket", "session01")


def test_legacy_by_task_skips_member_and_deleted_sessions(monkeypatch):
    infos = [SimpleNamespace(session_id=name, extra={}) for name in ("deleted", "member", "shared")]
    sessions = {"member": SimpleNamespace(user_id="other", shared=False), "shared": SimpleNamespace(user_id="other", shared=True)}
    engine = SimpleNamespace(get_session=sessions.get, session_manager=SimpleNamespace(index=SimpleNamespace(find_extra_info_by_task_id=lambda _: infos)))
    monkeypatch.setattr(session_extra_info, "get_engine", lambda: engine)
    monkeypatch.setattr(session_extra_info, "_extra_info_to_dict", lambda info, sid: {"session_id": sid})
    assert session_extra_info.get_session_extra_info_by_task("task", "viewer") == {"session_id": "shared"}


@pytest.mark.asyncio
async def test_project_membership_revocation_is_observed_on_next_request(monkeypatch):
    session = SimpleNamespace(user_id="other", shared=False)
    engine = SimpleNamespace(get_session=lambda _: session)
    membership = {"viewer"}
    store = SimpleNamespace(get_by_session=lambda _: SimpleNamespace(id=1), is_member=lambda _, viewer: viewer in membership)
    monkeypatch.setattr(sessions_helpers, "get_agent_board_store_optional", lambda: store)
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    sio = SimpleNamespace(get_session=AsyncMock(return_value={"user_id": "viewer"}))
    assert sessions_helpers._get_readable_session(engine, "session01", "viewer") is session
    assert await socketio_handlers._resolve_session_access_level(sio, "socket", "session01") == "viewer"
    membership.clear()
    assert_access(lambda: sessions_helpers._get_readable_session(engine, "session01", "viewer"), False, 403)
    assert await socketio_handlers._resolve_session_access_level(sio, "socket", "session01") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("owner,shared", [("viewer", False), ("other", True)])
async def test_owner_and_shared_fast_paths_do_not_query_membership(monkeypatch, owner, shared):
    session = SimpleNamespace(user_id=owner, shared=shared)
    engine = SimpleNamespace(get_session=lambda _: session)
    def unexpected_query(*_):
        pytest.fail("owner/shared fast path must not add membership IO")
    monkeypatch.setattr(sessions_helpers, "_is_session_project_member", unexpected_query)
    monkeypatch.setattr(socketio_handlers, "_is_session_project_member", unexpected_query)
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    assert sessions_helpers._get_readable_session(engine, "session01", "viewer") is session
    sio = SimpleNamespace(get_session=AsyncMock(return_value={"user_id": "viewer"}))
    assert await socketio_handlers._resolve_session_access_level(sio, "socket", "session01") in {"owner", "viewer"}
