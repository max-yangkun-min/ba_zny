from __future__ import annotations

from types import SimpleNamespace

from blade_agent.host.llm import model_capabilities as capabilities


def test_fetch_model_capabilities_uses_process_cache(monkeypatch):
    calls = 0

    def fake_get(*args, **kwargs):
        nonlocal calls
        calls += 1
        return SimpleNamespace(status_code=200, json=lambda: {"data": [{"id": "m"}]})

    monkeypatch.setattr(capabilities.httpx, "get", fake_get)
    capabilities.clear_model_capabilities_cache()
    first = capabilities.fetch_model_capabilities(
        base_url="http://provider", api_key="key"
    )
    second = capabilities.fetch_model_capabilities(
        base_url="http://provider", api_key="key"
    )

    assert calls == 1
    assert first is second


def test_fetch_model_capabilities_does_not_cache_failures(monkeypatch):
    calls = 0

    def fake_get(*args, **kwargs):
        nonlocal calls
        calls += 1
        return SimpleNamespace(status_code=503, json=lambda: {})

    monkeypatch.setattr(capabilities.httpx, "get", fake_get)
    capabilities.clear_model_capabilities_cache()
    assert (
        capabilities.fetch_model_capabilities(base_url="http://provider", api_key="key")
        is None
    )
    assert (
        capabilities.fetch_model_capabilities(base_url="http://provider", api_key="key")
        is None
    )

    assert calls == 2
