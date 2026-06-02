from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server.model_options import parse_allowed_model_patterns, parse_model_aliases
from blade_agent.server.routes import config


@pytest.fixture(autouse=True)
def clear_models_cache() -> None:
    config._clear_models_cache_for_tests()


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(config.router)
    return TestClient(app)


def test_models_config_returns_default_and_remote_models(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "model-b")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    monkeypatch.setenv("API_KEY", "secret")

    def fake_get(url: str, **kwargs):
        assert url == "http://model.test/v1/models"
        assert kwargs["headers"] == {"Authorization": "Bearer secret"}
        return httpx.Response(
            200,
            json={
                "data": [
                    {"id": "model-a"},
                    {"id": "model-b"},
                    {"id": "model-a"},
                    {"id": ""},
                    {"name": "invalid"},
                ],
            },
        )

    monkeypatch.setattr(config.httpx, "get", fake_get)

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {
        "default": "model-b",
        "models": [
            {"id": "model-a", "label": "model-a"},
            {"id": "model-b", "label": "model-b"},
        ],
    }


def test_models_config_only_includes_text_input_models(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "text-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        config.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "text-model", "input": ["text"]},
                    {"id": "vision-model", "input": ["image"]},
                    {"id": "mixed-model", "input": ["image", "text"]},
                    {"id": "legacy-model"},
                    {"id": "unknown-input-model", "input": "text"},
                ]
            },
        ),
    )

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {
        "default": "text-model",
        "models": [
            {"id": "text-model", "label": "text-model"},
            {"id": "mixed-model", "label": "mixed-model"},
            {"id": "legacy-model", "label": "legacy-model"},
            {"id": "unknown-input-model", "label": "unknown-input-model"},
        ],
    }


def test_models_config_reads_openrouter_input_modalities(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "text-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        config.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "text-model",
                        "architecture": {"input_modalities": ["text"]},
                    },
                    {
                        "id": "image-model",
                        "architecture": {"input_modalities": ["image"]},
                    },
                    {
                        "id": "mixed-model",
                        "architecture": {"input_modalities": ["image", "text"]},
                    },
                ]
            },
        ),
    )

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {
        "default": "text-model",
        "models": [
            {"id": "text-model", "label": "text-model"},
            {"id": "mixed-model", "label": "mixed-model"},
        ],
    }


def test_models_config_does_not_fallback_when_all_remote_models_are_non_text(
    monkeypatch,
) -> None:
    monkeypatch.setenv("MODEL_ID", "vision-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        config.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={"data": [{"id": "vision-model", "input": ["image"]}]},
        ),
    )

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {"default": "", "models": []}


def test_models_config_keeps_allowed_default_when_remote_omits_it(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "provider/default-text-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "default-text-model")

    monkeypatch.setattr(
        config.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "provider/other-text-model", "input": ["text"]},
                    {"id": "provider/vision-model", "input": ["image"]},
                ]
            },
        ),
    )

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {
        "default": "provider/default-text-model",
        "models": [
            {
                "id": "provider/default-text-model",
                "label": "provider/default-text-model",
            }
        ],
    }


def test_models_config_degrades_to_default_when_base_url_missing(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.delenv("BASE_URL", raising=False)

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {
        "default": "env-model",
        "models": [{"id": "env-model", "label": "env-model"}],
    }


def test_models_config_degrades_on_bad_response(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        config.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(200, json={"items": []}),
    )

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {
        "default": "env-model",
        "models": [{"id": "env-model", "label": "env-model"}],
    }


def test_models_config_degrades_on_request_error(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    def fail(*args, **kwargs):
        raise httpx.ConnectError("offline")

    monkeypatch.setattr(config.httpx, "get", fail)

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {
        "default": "env-model",
        "models": [{"id": "env-model", "label": "env-model"}],
    }


def test_models_config_caches_remote_models_for_ten_minutes(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "model-a")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    now = 1000.0
    calls = 0

    monkeypatch.setattr(config.time, "monotonic", lambda: now)

    def fake_get(*args, **kwargs):
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"data": [{"id": f"model-{calls}"}]})

    monkeypatch.setattr(config.httpx, "get", fake_get)

    with _client() as client:
        first = client.get("/api/config/models")
        second = client.get("/api/config/models")

    expected = {"default": "model-1", "models": [{"id": "model-1", "label": "model-1"}]}
    assert first.json() == expected
    assert second.json() == expected
    assert calls == 1


def test_models_config_refreshes_cache_after_ttl(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "model-a")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    now = 1000.0
    calls = 0

    monkeypatch.setattr(config.time, "monotonic", lambda: now)

    def fake_get(*args, **kwargs):
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"data": [{"id": f"model-{calls}"}]})

    monkeypatch.setattr(config.httpx, "get", fake_get)

    with _client() as client:
        first = client.get("/api/config/models")
        now += config.MODELS_CACHE_TTL_SECONDS + 1
        second = client.get("/api/config/models")

    assert first.json() == {
        "default": "model-1",
        "models": [{"id": "model-1", "label": "model-1"}],
    }
    assert second.json() == {
        "default": "model-2",
        "models": [{"id": "model-2", "label": "model-2"}],
    }
    assert calls == 2


def test_parse_allowed_model_patterns() -> None:
    assert parse_allowed_model_patterns(" deepseek, claude-sonnet,, kimi ") == [
        "deepseek",
        "claude-sonnet",
        "kimi",
    ]


def test_parse_model_aliases_uses_first_colon() -> None:
    assert parse_model_aliases("model-a:Alpha, provider/model-b:Beta:Plus, broken") == {
        "model-a": "Alpha",
        "provider/model-b": "Beta:Plus",
    }


def test_models_config_filters_and_labels_models(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "provider/deepseek-v4")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "deepseek,kimi")
    monkeypatch.setenv("BLADE_MODEL_ALIASES", "provider/deepseek-v4:DeepSeek V4")

    monkeypatch.setattr(
        config.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "provider/deepseek-v4"},
                    {"id": "anthropic/claude-opus"},
                    {"id": "moonshot/kimi-k2"},
                ]
            },
        ),
    )

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {
        "default": "provider/deepseek-v4",
        "models": [
            {"id": "provider/deepseek-v4", "label": "DeepSeek V4"},
            {"id": "moonshot/kimi-k2", "label": "moonshot/kimi-k2"},
        ],
    }
