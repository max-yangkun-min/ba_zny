import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from blade_agent.server.routes import resources


@pytest.mark.asyncio
async def test_app_callback_checks_owner_before_using_archive(monkeypatch):
    calls = SimpleNamespace(call_tool=AsyncMock())
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="owner"), mcp_app_tool_calls=calls)
    monkeypatch.setattr(resources, "get_engine", lambda: engine)
    with pytest.raises(HTTPException) as caught:
        await resources.call_mcp_app("session", "card", resources.MCPAppCallRequest(request_id="r", name="tool"),
                                     Request({"type": "http"}),
                                     SimpleNamespace(user_id="other"))
    assert caught.value.status_code == 403
    calls.call_tool.assert_not_called()


@pytest.mark.asyncio
async def test_app_callback_notifies_only_after_durable_result(monkeypatch):
    events = []

    async def call(*args, **kwargs):
        events.append("persisted")
        return SimpleNamespace(response={"content": []}, replayed=False)

    async def emit(*args, **kwargs):
        assert events == ["persisted"]
        events.append("broadcast")

    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="owner"),
                             mcp_app_tool_calls=SimpleNamespace(call_tool=call))
    monkeypatch.setattr(resources, "get_engine", lambda: engine)
    monkeypatch.setattr(resources, "get_socketio_server", lambda: SimpleNamespace(emit=emit))
    async def receive():
        await asyncio.Future()

    response = await resources.call_mcp_app("session", "card", resources.MCPAppCallRequest(request_id="r", name="tool"),
                                            Request({"type": "http"}, receive=receive),
                                            SimpleNamespace(user_id="owner"))
    assert response == {"response": {"content": []}, "replayed": False}
    assert events == ["persisted", "broadcast"]


@pytest.mark.asyncio
async def test_browser_disconnect_cancels_and_drains_app_call(monkeypatch):
    started = asyncio.Event()
    drained = asyncio.Event()

    async def call(*args, **kwargs):
        started.set()
        try:
            await asyncio.Future()
        finally:
            drained.set()

    async def disconnected():
        await started.wait()
        # BaseHTTPMiddleware's receive also checkpoints before consuming a
        # queued disconnect; Request.is_disconnected polling cancels here.
        await asyncio.sleep(0)
        return {"type": "http.disconnect"}

    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="owner"),
                             mcp_app_tool_calls=SimpleNamespace(call_tool=call))
    monkeypatch.setattr(resources, "get_engine", lambda: engine)
    with pytest.raises(HTTPException) as caught:
        await asyncio.wait_for(resources.call_mcp_app(
            "session", "card", resources.MCPAppCallRequest(request_id="r", name="tool"),
            Request({"type": "http"}, receive=disconnected), SimpleNamespace(user_id="owner")), timeout=1)
    assert caught.value.status_code == 499
    assert drained.is_set()
