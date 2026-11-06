"""Pack session creation is an idempotent, off-loop business operation."""
import asyncio
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.server import bridge, deps
from blade_agent.server.runner_dispatch import ChatInput
from blade_agent.server.runner_input import PackSessionLookup, ensure_pack_session


@pytest.mark.asyncio
async def test_first_tag_creates_once_off_loop_and_checks_owner(monkeypatch, tmp_path):
    event_thread = threading.get_ident()
    sessions = {}
    creates = []

    def get(sid):
        assert threading.get_ident() != event_thread
        return sessions.get(sid)

    def create(**kwargs):
        assert threading.get_ident() != event_thread
        creates.append(kwargs)
        sid = kwargs["session_id"]
        sessions[sid] = SimpleNamespace(user_id=kwargs["user_id"])
        return sid

    engine = SimpleNamespace(_workspace=tmp_path, get_session=get, create_session=create)
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    emitted = []

    class Socket:
        async def emit(self, event, payload, room):
            emitted.append((event, payload, room))

    def snapshot(user_id, session_id):
        assert threading.get_ident() != event_thread
        return {"id": session_id, "user_id": user_id, "intent": "1234 案件"}

    monkeypatch.setattr(deps, "get_socketio_server", Socket)
    monkeypatch.setattr(bridge, "_load_created_session", snapshot)
    lookup = PackSessionLookup(session_id="pk-" + "a" * 24, user_id="u", title="1234 案件")
    results = await asyncio.gather(*(ensure_pack_session(lookup) for _ in range(8)))
    assert all(r == {"session_id": lookup.session_id} for r in results)
    assert len(creates) == 1
    assert creates[0]["intent"] == "1234 案件"
    assert emitted == [("session:created", {
        "session_id": lookup.session_id,
        "session": {"id": lookup.session_id, "user_id": "u", "intent": "1234 案件"},
    }, "user:u")]
    with pytest.raises(HTTPException) as error:
        await ensure_pack_session(lookup.model_copy(update={"user_id": "other"}))
    assert error.value.status_code == 404


def test_pack_event_input_round_trips_without_projection_or_loop_changes():
    source = {"pack": "cases", "version": "1", "title": "案件台", "event_id": "e1", "tag": "case:1234"}
    raw = {"message": "法院传票", "start_reason": "pack-event", "client_request_id": "pe_1", "command_id": "qm_1", "pack_event": source}
    assert ChatInput.model_validate(raw).model_dump(exclude_unset=True) == raw


@pytest.mark.asyncio
async def test_pack_session_uses_existing_socket_access_contract(monkeypatch):
    from blade_agent.server import socketio_handlers

    lookup = PackSessionLookup(session_id="pk-" + "a" * 24, user_id="u", title="案件")
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u", shared=False))
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "_is_session_project_member", lambda *args: False)

    class Socket:
        def __init__(self, user):
            self.user = user

        async def get_session(self, sid):
            return {"user_id": self.user}

    assert await socketio_handlers._resolve_session_access_level(Socket("u"), "socket", lookup.session_id) == "owner"
    assert await socketio_handlers._resolve_session_access_level(Socket("other"), "socket", lookup.session_id) is None
