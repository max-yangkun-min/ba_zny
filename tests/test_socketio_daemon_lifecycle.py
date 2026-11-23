from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI


@pytest.mark.asyncio
async def test_capture_requires_current_owned_computer(tmp_path, monkeypatch) -> None:
    """A pushed image cannot bypass disabled links, tenant isolation or deleted sessions."""
    import threading
    from unittest.mock import AsyncMock

    import sqlalchemy as sa
    from sqlalchemy import event

    from blade_agent.host import db
    from blade_agent.host.db_models import SessionRow
    from blade_agent.server import daemon_capture, deps, service_auth
    from blade_agent.server.session_computer_store import SessionComputerStore
    from blade_agent.server.daemon_store import DaemonStore

    service_key = bytes(range(32))
    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: service_key)
    client = FastAPI()
    client.include_router(daemon_capture.router)
    transport = httpx.ASGITransport(app=client)
    headers = {"Authorization": "Bearer " + service_key.hex()}

    async def deliver(payload, auth_headers):
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as requester:
            return await requester.post("/internal/daemon-capture", json=payload, headers=auth_headers)

    assert (await deliver({}, {})).status_code == 401
    assert (await deliver({
        "daemon_id": "d", "user_id": "u",
        "event": {"type": "room:arbitrary", "session_id": "mine"},
    }, headers)).status_code == 422

    path = tmp_path / "capture.db"
    store = SessionComputerStore(path)
    with store._session() as session:
        session.add_all([
            SessionRow(id="mine", intent="test", user_id="u1", created_at="now", updated_at="now"),
            SessionRow(id="theirs", intent="test", user_id="u2", created_at="now", updated_at="now"),
        ])
        session.commit()
    daemon = DaemonStore(path).upsert_instance("u1", "machine-1", hostname="mac")
    daemon_id = daemon.id
    store.set_enabled("theirs", daemon_id, "u1", True)
    emit = AsyncMock()
    monkeypatch.setattr(deps, "get_session_computer_store", lambda: store)
    monkeypatch.setattr(deps, "get_socketio_server", lambda: SimpleNamespace(emit=emit))
    loop_thread = threading.get_ident()
    queries = []

    def on_query(*_args):
        assert threading.get_ident() != loop_thread
        queries.append(1)

    engine = db.get_engine(path)

    async def forward(sid="mine", daemon=daemon_id, user="u1", kind="daemon:capture_frame"):
        message = {"type": kind, "session_id": sid, "stream_id": "cap_test", "data_base64": "frame"}
        event.listen(engine, "before_cursor_execute", on_query)
        before = len(queries)
        try:
            response = await deliver({"daemon_id": daemon, "user_id": user, "event": message}, headers)
            assert response.status_code == 200
        finally:
            event.remove(engine, "before_cursor_execute", on_query)
        assert len(queries) == before + 1
        return message

    for kind in ("daemon:capture_frame", "daemon:capture_stopped"):
        message = await forward(kind=kind)
        emit.assert_awaited_with(kind, message, room="mine")
    emit.reset_mock()
    await forward(daemon="unlinked")
    await forward(user="u2")
    await forward(sid="theirs")
    store.set_enabled("mine", daemon_id, "u1", False)
    await forward()
    store.set_enabled("mine", daemon_id, "u1", True)
    with store._session() as session:
        session.execute(sa.delete(SessionRow).where(SessionRow.id == "mine"))
        session.commit()
    await forward()
    emit.assert_not_awaited()
