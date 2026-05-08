from __future__ import annotations

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server.routes import config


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
    assert response.json() == {"default": "model-b", "models": ["model-a", "model-b"]}


def test_models_config_degrades_to_default_when_base_url_missing(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.delenv("BASE_URL", raising=False)

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {"default": "env-model", "models": []}


def test_models_config_degrades_on_bad_response(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(config.httpx, "get", lambda *args, **kwargs: httpx.Response(200, json={"items": []}))

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {"default": "env-model", "models": []}


def test_models_config_degrades_on_request_error(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    def fail(*args, **kwargs):
        raise httpx.ConnectError("offline")

    monkeypatch.setattr(config.httpx, "get", fail)

    with _client() as client:
        response = client.get("/api/config/models")

    assert response.status_code == 200
    assert response.json() == {"default": "env-model", "models": []}
