"""An explicit in-memory model transport for room route unit tests."""
from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest

from blade_agent.host.llm import LLMProfile
from blade_agent.host.llm import client as llm_client
from blade_agent.server import chat_room_agents


@pytest.fixture
def room_wake_model(monkeypatch, offline_model_http):
    """Keep the real wake prompt, client, SSE parser and YES/NO decision path."""
    model = SimpleNamespace(answer="YES", requests=[])

    def respond(request):
        assert str(request.url) == "http://127.0.0.1:9/v1/chat/completions"
        assert "authorization" not in request.headers
        model.requests.append(json.loads(request.content))
        chunk = {
            "id": "room-wake-fixture", "object": "chat.completion.chunk",
            "created": 0, "model": "offline-room-gate",
            "choices": [{"index": 0, "delta": {"content": model.answer}, "finish_reason": "stop"}],
        }
        return httpx.Response(
            200, headers={"content-type": "text/event-stream"},
            text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n",
        )

    transport = httpx.MockTransport(respond)
    patched_httpx = SimpleNamespace(**vars(httpx))
    def mock_client(**kwargs):
        kwargs["transport"] = transport
        return httpx.AsyncClient(**kwargs)

    patched_httpx.AsyncClient = mock_client
    monkeypatch.setattr(llm_client, "httpx", patched_httpx)
    profile = LLMProfile(
        model="offline-room-gate", api_base="http://127.0.0.1:9/v1",
        model_auth_mode="none", supports_vision=False,
        model_capabilities_resolved=True,
    )
    monkeypatch.setattr(chat_room_agents, "_build_wake_client", lambda _member: llm_client.OpenAICompatLLMClient(profile))
    return model
