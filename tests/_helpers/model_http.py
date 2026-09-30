"""Explicit in-memory HTTP boundary for Engine and route unit fixtures."""
from __future__ import annotations

import httpx
import pytest


class OfflineModelHTTP:
    """Keep real profile/client parsing, without any socket-capable transport."""
    def __init__(self):
        self.catalog = {"data": []}
        self.calls: list[tuple[str, str]] = []
        self.unexpected: list[tuple[str, str]] = []
        self.transport = httpx.MockTransport(self.handle)

    def handle(self, request: httpx.Request) -> httpx.Response:
        identity = (request.method, request.url.path)
        self.calls.append(identity)
        if request.method == "GET" and request.url.path.rstrip("/").endswith("/models"):
            return httpx.Response(200, json=self.catalog)
        self.unexpected.append(identity)
        raise AssertionError(f"Undeclared offline model response: {identity}")

    def __getattr__(self, name):
        return getattr(httpx, name)

    def Client(self, *args, **kwargs):
        kwargs.setdefault("transport", self.transport)
        kwargs["trust_env"] = False
        return httpx.Client(*args, **kwargs)

    def AsyncClient(self, *args, **kwargs):
        kwargs.setdefault("transport", self.transport)
        kwargs["trust_env"] = False
        return httpx.AsyncClient(*args, **kwargs)

    def request(self, method, url, **kwargs):
        settings = {key: kwargs.pop(key) for key in ("verify", "timeout") if key in kwargs}
        with self.Client(**settings) as client:
            return client.request(method, url, **kwargs)

    def get(self, url, **kwargs):
        return self.request("GET", url, **kwargs)

    def post(self, url, **kwargs):
        return self.request("POST", url, **kwargs)


@pytest.fixture
def offline_model_metadata(monkeypatch):
    """Isolate profile catalog probes while keeping the model client wire real."""
    from blade_agent.host.llm import config, model_capabilities

    boundary = OfflineModelHTTP()
    for module in (config, model_capabilities):
        if hasattr(module, "httpx"):
            monkeypatch.setattr(module, "httpx", boundary)
    yield boundary
    assert not boundary.unexpected, f"Undeclared model responses: {boundary.unexpected}"


@pytest.fixture
def offline_model_http(monkeypatch, offline_model_metadata):
    """Route units also reject undeclared model-completion HTTP requests."""
    from blade_agent.host.llm import client

    monkeypatch.setattr(client, "httpx", offline_model_metadata)
    return offline_model_metadata
