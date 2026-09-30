"""Explicit profile fixtures keep real model parsing on in-memory transport."""
import socket

import pytest

from blade_agent.host.llm import config, model_capabilities
from tests._helpers.model_http import OfflineModelHTTP


def test_engine_catalog_transport_never_resolves_or_connects(offline_model_http, monkeypatch):
    def forbidden(*_args, **_kwargs):
        raise AssertionError("fixture attempted a real socket/DNS operation")
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setattr(socket.socket, "connect", forbidden)
    profile = config.LLMProfile(model="test-model", api_base="http://example.com", api_key="test-only")
    from blade_agent.host._engine_model_config import _runtime_profile
    resolved = _runtime_profile(profile)
    assert resolved.model == "test-model"
    assert ("GET", "/models") in offline_model_http.calls
    assert model_capabilities.fetch_model_capabilities(base_url="http://example.com", api_key="test-only") is not None


@pytest.mark.asyncio
async def test_undeclared_chat_response_fails_without_network(monkeypatch):
    boundary = OfflineModelHTTP()
    def forbidden(*_args, **_kwargs):
        raise AssertionError("fixture attempted a real socket/DNS operation")
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setattr(socket.socket, "connect", forbidden)
    async with boundary.AsyncClient() as client:
        with pytest.raises(AssertionError, match="Undeclared offline model response"):
            await client.post("https://example.com/v1/chat/completions", json={"messages": []})
    assert boundary.unexpected == [("POST", "/v1/chat/completions")]
