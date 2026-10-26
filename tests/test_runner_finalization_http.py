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
