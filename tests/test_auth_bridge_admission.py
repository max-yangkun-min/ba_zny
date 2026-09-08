from __future__ import annotations

import asyncio

import httpx
import pytest
from blade_auth_client import CasdoorClaims
from starlette.responses import JSONResponse

from blade_agent.server import api_key_middleware, app as app_module
from blade_agent.server.auth_bridge_admission import AuthBridgeAdmission


@pytest.mark.asyncio
async def test_real_app_rejects_before_pat_verification_and_provision(
    tmp_path, user_db, monkeypatch
):
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = 0
    user = user_db.ensure_casdoor_user("bridge-user", "bridge-user")

    async def verify(token):
        nonlocal calls
        calls += 1
        if calls == 2:
            entered.set()
        await release.wait()
        return user, CasdoorClaims(sub=user.id)

    monkeypatch.setattr(api_key_middleware, "verify_and_provision_cached", verify)
    monkeypatch.setattr(
        app_module,
        "AuthBridgeAdmission",
        lambda app: AuthBridgeAdmission(app, capacity=2),
    )
    (tmp_path / "skills").mkdir()
    (tmp_path / "workspace").mkdir()
    app = app_module.create_app(
        workspace=tmp_path / "workspace", skills_path=tmp_path / "skills"
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        headers = {"Authorization": "Bearer sk-blade-v3-offline-fixture"}
        first = [
            asyncio.create_task(client.get("/api/internal/whoami", headers=headers))
            for _ in range(2)
        ]
        try:
            await asyncio.wait_for(entered.wait(), 2)
            rejected = await asyncio.wait_for(
                client.get(
                    "/api/internal/whoami",
                    headers={**headers, "Origin": "https://client.example"},
                ),
                2,
            )
            assert rejected.status_code == 429
            assert rejected.headers["retry-after"] == "1"
            assert (
                rejected.headers["access-control-allow-origin"]
                == "https://client.example"
            )
            assert (
                "retry-after"
                in rejected.headers["access-control-expose-headers"].lower()
            )
            assert calls == 2  # The PAT middleware itself was never entered.
            version = await client.get("/api/version")
            assert version.status_code == 200
            assert "version" in version.json()
            release.set()
            results = await asyncio.gather(*first)
            assert [result.status_code for result in results] == [200, 200]
            assert all(result.json() == {"user_id": user.id} for result in results)
            assert (
                await client.get("/api/internal/whoami", headers=headers)
            ).status_code == 200
        finally:
            release.set()
            await asyncio.gather(*first, return_exceptions=True)


@pytest.mark.asyncio
async def test_cancel_and_failure_release_slot_without_queuing():
    entered = asyncio.Event()
    release = asyncio.Event()
    fail = False

    async def downstream(scope, receive, send):
        entered.set()
        await release.wait()
        if fail:
            raise RuntimeError("verification failed")
        await JSONResponse({"user_id": "user"})(scope, receive, send)

    gate = AuthBridgeAdmission(downstream, capacity=1)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=gate), base_url="http://test"
    ) as client:
        request = asyncio.create_task(client.get("/api/internal/whoami"))
        await asyncio.wait_for(entered.wait(), 2)
        rejected = await client.get("/api/internal/whoami/")
        assert rejected.status_code == 429
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
        assert gate._in_flight == 0
        release.set()
        fail = True
        with pytest.raises(RuntimeError, match="verification failed"):
            await client.get("/api/internal/whoami")
        assert gate._in_flight == 0
        fail = False
        assert (await client.get("/api/internal/whoami")).status_code == 200


@pytest.mark.asyncio
async def test_disconnect_monitor_preserves_request_body_messages():
    incoming = asyncio.Queue()
    await incoming.put({"type": "http.request", "body": b"first", "more_body": True})
    await incoming.put({"type": "http.request", "body": b"last", "more_body": False})
    received = []
    sent = []

    async def downstream(scope, receive, send):
        while True:
            message = await receive()
            received.append(message)
            if not message.get("more_body"):
                break
        await JSONResponse({"ok": True})(scope, receive, send)

    async def send(message):
        sent.append(message)

    gate = AuthBridgeAdmission(downstream)
    await gate(
        {"type": "http", "path": "/api/internal/whoami", "method": "GET"},
        incoming.get,
        send,
    )
    assert [message["body"] for message in received] == [b"first", b"last"]
    assert [message["more_body"] for message in received] == [True, False]
    assert sent[0]["status"] == 200 and gate._in_flight == 0


@pytest.mark.asyncio
@pytest.mark.e2e
async def test_closing_real_tcp_peer_cancels_auth_without_waiting_for_oauth_timeout(
    tmp_path, monkeypatch
):
    import socket
    from contextlib import contextmanager
    import uvicorn
    from blade_agent.server import auth_setup

    started, cancelled, ready = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def verify(token):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    gates = []

    def make_gate(app):
        gate = AuthBridgeAdmission(app, capacity=1)
        gates.append(gate)
        return gate

    monkeypatch.setattr(app_module, "AuthBridgeAdmission", make_gate)
    monkeypatch.setattr(auth_setup, "_verify_provision_cache", {})
    monkeypatch.setattr(auth_setup, "_verify_provision_inflight", {})
    (tmp_path / "skills").mkdir()
    (tmp_path / "workspace").mkdir()
    app = app_module.create_app(
        workspace=tmp_path / "workspace", skills_path=tmp_path / "skills"
    )
    monkeypatch.setattr(auth_setup.get_auth(), "verify", verify)

    class Server(uvicorn.Server):
        @contextmanager
        def capture_signals(self):
            yield

        async def startup(self, sockets=None):
            await super().startup(sockets)
            ready.set()

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    server = Server(
        uvicorn.Config(
            app, lifespan="off", ws="none", log_level="error", log_config=None
        )
    )
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    writer = None
    try:
        await asyncio.wait_for(ready.wait(), 2)
        _, writer = await asyncio.open_connection(*listener.getsockname())
        writer.write(
            b"GET /api/internal/whoami HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer sk-blade-v3-offline-fixture\r\n\r\n"
        )
        await writer.drain()
        await asyncio.wait_for(started.wait(), 2)
        writer.close()
        await writer.wait_closed()
        await asyncio.wait_for(cancelled.wait(), 2)
        async with asyncio.timeout(2):
            while gates[0]._in_flight or auth_setup._verify_provision_inflight:
                await asyncio.sleep(0)
    finally:
        if writer is not None:
            writer.close()
        server.should_exit = True
        await asyncio.wait_for(serving, 3)
        listener.close()
