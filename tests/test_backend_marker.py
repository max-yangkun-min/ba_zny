from __future__ import annotations

from fastapi import FastAPI, Response
from fastapi.testclient import TestClient

from blade_agent.server.backend_marker import BackendMarker


def _client() -> TestClient:
    app = FastAPI()

    @app.get("/api/ok")
    def ok() -> dict[str, bool]:
        return {"ok": True}

    @app.get("/api/proxied")
    def proxied() -> Response:
        # Stands in for a response this instance relayed from another backend.
        return Response(status_code=200, headers={"X-Blade-Backend": "go"})

    return TestClient(BackendMarker(app))


def test_response_reports_the_python_backend() -> None:
    response = _client().get("/api/ok")
    assert response.headers["X-Blade-Backend"] == "python"


def test_error_response_also_reports_the_backend() -> None:
    response = _client().get("/api/missing")
    assert response.status_code == 404
    assert response.headers["X-Blade-Backend"] == "python"


def test_relayed_response_keeps_the_backend_that_produced_it() -> None:
    response = _client().get("/api/proxied")
    assert response.headers["X-Blade-Backend"] == "go"
