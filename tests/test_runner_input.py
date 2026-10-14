"""Business preparation remains short, owner-independent and off the event loop."""
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
import threading
import json

import pytest
from fastapi import HTTPException

from blade_agent.server import deps
from blade_agent.server.runner_input import QueueInputLookup, prepare_queue_input
from blade_agent.server.routes import app_cli


@pytest.mark.asyncio
async def test_queue_preparation_preserves_context_and_does_not_deliver(monkeypatch, tmp_path):
    event_thread = threading.get_ident()
    session = SimpleNamespace(user_id="u", model=None, shared=False)
    def get_session(sid):
        assert threading.get_ident() != event_thread
        return session if sid == "s1" else None
    engine = SimpleNamespace(get_session=get_session, ensure_user_home_async=AsyncMock())
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: SimpleNamespace(runtime_type="sandbox", runtime_state="active")))
    @asynccontextmanager
    async def lock(_):
        yield
    monkeypatch.setattr(app_cli, "app_cli_state_lock", lock)
    monkeypatch.setattr(app_cli, "reconcile_app_background_refs", AsyncMock())
    def runtime(*_):
        assert threading.get_ident() != event_thread
        return {"command": "business", "APP_TOKEN": "private"}
    monkeypatch.setattr(app_cli, "get_app_cli_runtime", runtime)
    state = tmp_path / "s1"
    monkeypatch.setattr(app_cli, "_session_paths", lambda *_: (state, "/runtime/s1"))
    retained_text, stale_text = "{}", '{"old":true}'
    retained_id, stale_id = map(app_cli.app_context_snapshot_id, (retained_text, stale_text))
    app_cli.write_app_context(engine, "s1", retained_id, retained_text)
    app_cli.write_app_context(engine, "s1", stale_id, stale_text, {retained_id})
    task_dir = state / "bg_logs" / "bg-keep"
    task_dir.mkdir(parents=True)
    (task_dir / "meta.json").write_text(json.dumps({"app_resources": {"context_snapshot_id": retained_id}}))
    lookup = QueueInputLookup(session_id="s1", user_id="u", command_id="queue-1", client_request_id="request-1", message="你好", options={"thinking_override": False, "context_attachments": [{"id": "a", "label": "a", "content": "facts", "data": {"n": 9007199254740993}}]})
    result = await prepare_queue_input(lookup)
    assert (state / "app-cli" / "contexts" / f"{retained_id}.json").exists()
    assert not (state / "app-cli" / "contexts" / f"{stale_id}.json").exists()
    assert result["input"]["command_id"] == "queue-1"
    assert result["input"]["client_request_id"] == "request-1"
    assert result["input"]["thinking_override"] is False
    assert result["input"]["context_attachments"][0]["data"]["n"] == 9007199254740993
    assert result["runtime_env"] == {"APP_TOKEN": "private"}
    assert "business" in result["input"]["app_runtime_note"]
    engine.ensure_user_home_async.assert_awaited_once_with("u")
    with pytest.raises(HTTPException) as error:
        await prepare_queue_input(lookup.model_copy(update={"user_id": "other"}))
    assert error.value.status_code == 404


@pytest.mark.asyncio
async def test_queue_preparation_rejects_closed_or_native_before_side_effects(monkeypatch):
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="u"), ensure_user_home_async=AsyncMock())
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    for binding in (SimpleNamespace(runtime_type="native", runtime_state="active"), SimpleNamespace(runtime_type="sandbox", runtime_state="closing")):
        monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: binding))
        with pytest.raises(HTTPException) as error:
            await prepare_queue_input(QueueInputLookup(session_id="s1", user_id="u", command_id="queue-1", message="hi"))
        assert error.value.status_code == 409
    engine.ensure_user_home_async.assert_not_awaited()
