"""Real TCP disconnects must release finalization's HTTP admission slot."""

import asyncio
import socket
from contextlib import asynccontextmanager

import httpx
import pytest
import uvicorn
from fastapi import FastAPI, Request

from blade_agent.server import runner_finalization as finalization
from blade_agent.server.http_admission import HTTPAdmission, HTTPBudgets, overload_response


@asynccontextmanager
async def live_server(app):
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    server = uvicorn.Server(uvicorn.Config(app, lifespan="off", log_level="error"))
    task = asyncio.create_task(server.serve(sockets=[sock]))
    try:
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(0.01)
        yield sock.getsockname()[1]
    finally:
        server.should_exit = True
        await asyncio.wait_for(task, 5)
        sock.close()


@pytest.mark.asyncio
async def test_tcp_disconnect_releases_slot_and_finalization_does_not_starve_sessions():
    app = FastAPI()
    pools = HTTPBudgets()
    started, cancelled = asyncio.Event(), asyncio.Event()

    # Match the BaseHTTPMiddleware receive wrapper present in the real app.
    @app.middleware("http")
    async def middleware(request, call_next):
        return await call_next(request)

    @app.post("/internal/runner/finalization/generate")
    async def generate(request: Request):
        await request.json()

        async def work():
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        return await finalization._until_disconnect(request, work())

    @app.get("/api/sessions")
    async def sessions():
        return {"ok": True}

    wrapped = HTTPAdmission(app, budgets=pools, rejection_app=overload_response())
    async with live_server(wrapped) as port:
        _, writer = await asyncio.open_connection("127.0.0.1", port)
        writer.write(
            b"POST /internal/runner/finalization/generate HTTP/1.1\r\n"
            b"Host: localhost\r\nContent-Type: application/json\r\n"
            b"Content-Length: 2\r\n\r\n{}"
        )
        await writer.drain()
        await asyncio.wait_for(started.wait(), 2)
        assert pools.active.get("ordinary", 0) == 0
        assert pools.active["finalization"] == 1
        async with httpx.AsyncClient() as client:
            response = await client.get(f"http://127.0.0.1:{port}/api/sessions")
            assert response.status_code == 200
        writer.close()
        await writer.wait_closed()
        await asyncio.wait_for(cancelled.wait(), 2)
        async with asyncio.timeout(2):
            while pools.active.get("finalization", 0):
                await asyncio.sleep(0.01)
        assert sum(pools.active.values()) == 0


@pytest.mark.asyncio
async def test_stalled_finalization_has_deadline_and_cancels_work(monkeypatch):
    monkeypatch.setattr(finalization, "FINALIZATION_TIMEOUT_SECONDS", 0.03)
    cancelled = asyncio.Event()

    async def work():
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    class Connected:
        async def receive(self):
            await asyncio.Event().wait()

    with pytest.raises(Exception) as error:
        await finalization._until_disconnect(Connected(), work())
    assert error.value.status_code == 504
    assert cancelled.is_set()


@pytest.mark.asyncio
async def test_completed_finalization_cleans_disconnect_watcher():
    stopped = asyncio.Event()

    class Connected:
        async def receive(self):
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()

    async def work():
        await asyncio.sleep(0)
        return {"records": [], "data": {}}

    assert await finalization._until_disconnect(Connected(), work()) == {"records": [], "data": {}}
    assert stopped.is_set()
