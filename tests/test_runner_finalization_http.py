"""Finalization must release HTTP capacity through the real receive middleware."""

import asyncio

import httpx
import pytest
from fastapi import FastAPI, Request
from starlette.middleware.base import BaseHTTPMiddleware

from blade_agent.server.http_admission import HTTPAdmission, HTTPBudgets, Limits, overload_response
from blade_agent.server.runner_finalization import _until_disconnect


@pytest.mark.asyncio
@pytest.mark.parametrize("failed", [False, True], ids=["success", "failure"])
async def test_finished_finalization_releases_http_capacity(failed):
    app = FastAPI()

    async def passthrough(request, call_next):
        return await call_next(request)

    # Match the receive wrappers from auth and session-owner middleware.
    for _ in range(2):
        app.add_middleware(BaseHTTPMiddleware, dispatch=passthrough)

    @app.post("/internal/runner/finalization/generate")
    async def generate(request: Request):
        await request.json()

        async def work():
            await asyncio.sleep(0)
            if failed:
                raise RuntimeError("finalization failed")
            return {"records": []}

        return await _until_disconnect(request, work())

    budgets = HTTPBudgets({"finalization": Limits(2, 1)})

    async def reject(scope, receive, send):
        await overload_response()(scope, receive, send)

    transport = httpx.ASGITransport(
        app=HTTPAdmission(app, budgets=budgets, rejection_app=reject),
        raise_app_exceptions=False,
    )
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # More requests than slots also checks that later finalizations can enter.
        for _ in range(3):
            response = await asyncio.wait_for(
                client.post("/internal/runner/finalization/generate", json={}), 1
            )
            assert response.status_code == (500 if failed else 200)
            assert budgets.active["finalization"] == 0
            assert budgets.active.get("ordinary", 0) == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("category,retryable", [
    ("model_not_found", False), ("authentication", False),
    ("rate_limit", True), ("upstream_unavailable", True),
])
async def test_provider_failure_is_a_controlled_response(monkeypatch, category, retryable):
    from fastapi import FastAPI
    from blade_agent.server import runner_finalization, deps, service_auth
    from blade_agent.host.llm.errors import ProviderLLMError

    async def fail(*args):
        raise ProviderLLMError(category, "private upstream message", retryable=retryable)

    async def run_without_disconnect(request, generation):
        return await generation

    monkeypatch.setattr(deps, "get_engine", lambda: object())
    monkeypatch.setattr(runner_finalization, "generate_finalization", fail)
    monkeypatch.setattr(runner_finalization, "_until_disconnect", run_without_disconnect)
    app = FastAPI()
    app.dependency_overrides[service_auth.require_service_auth] = lambda: None
    app.include_router(runner_finalization.create_finalization_router())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post("/internal/runner/finalization/generate", json={
            "session_id": "s", "run_id": "r", "run_end": {"run_id": "r"}, "task": "memory",
        })
    assert response.status_code == 503
    assert response.json() == {"detail": {"category": category, "retryable": retryable}}
    assert "private" not in response.text
