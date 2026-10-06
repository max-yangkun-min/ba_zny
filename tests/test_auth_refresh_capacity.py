from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from blade_auth_client import CasdoorClaims
from starlette.responses import JSONResponse

from blade_agent.server import auth_setup
from blade_agent.server.auth_bridge_admission import AuthBridgeAdmission


def reset_refresh_state(monkeypatch):
    monkeypatch.setattr(auth_setup, "_verify_provision_inflight", {})


async def drain_refreshes():
    tasks = [work.task for work in auth_setup._verify_provision_inflight.values()]
    if tasks:
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 2)


@pytest.mark.asyncio
async def test_completed_auth_is_not_cached_and_cold_work_is_bounded(user_db, monkeypatch):
    reset_refresh_state(monkeypatch)
    started, release = asyncio.Event(), asyncio.Event()
    calls = 0
    capacity = auth_setup._VERIFY_PROVISION_REFRESH_CAPACITY

    async def verify(token):
        nonlocal calls
        calls += 1
        if calls == capacity:
            started.set()
        await release.wait()
        return CasdoorClaims(sub=token)

    async def provision(claims):
        return user_db.ensure_casdoor_user(claims.sub, claims.sub)

    monkeypatch.setattr(auth_setup, "_auth", SimpleNamespace(verify=verify, provision=provision))
    tasks = [asyncio.create_task(auth_setup.verify_and_provision(str(i))) for i in range(capacity)]
    try:
        await asyncio.wait_for(started.wait(), 2)
        with pytest.raises(auth_setup.AuthRefreshBusy):
            await auth_setup.verify_and_provision("overflow")
        release.set()
        await asyncio.gather(*tasks)
        await auth_setup.verify_and_provision("0")
        assert calls == capacity + 1
        assert not auth_setup._verify_provision_inflight
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_peer_disconnect_does_not_cancel_another_singleflight_waiter(
    user_db, monkeypatch
):
    reset_refresh_state(monkeypatch)
    started, release = asyncio.Event(), asyncio.Event()
    cancelled = False
    calls = 0

    async def verify(token):
        nonlocal calls, cancelled
        calls += 1
        started.set()
        try:
            await release.wait()
            return CasdoorClaims(sub=token)
        except asyncio.CancelledError:
            cancelled = True
            raise

    async def provision(claims):
        return user_db.ensure_casdoor_user(claims.sub, claims.sub)

    monkeypatch.setattr(
        auth_setup, "_auth", SimpleNamespace(verify=verify, provision=provision)
    )

    async def downstream(scope, receive, send):
        user, _ = await auth_setup.verify_and_provision("shared")
        await JSONResponse({"user_id": user.id})(scope, receive, send)

    gate = AuthBridgeAdmission(downstream, capacity=1)
    inbound = asyncio.Queue()
    await inbound.put({"type": "http.request", "body": b"", "more_body": False})
    sent = []

    async def send(message):
        sent.append(message)

    peer = asyncio.create_task(
        gate(
            {"type": "http", "path": "/api/internal/whoami", "method": "GET"},
            inbound.get,
            send,
        )
    )
    await asyncio.wait_for(started.wait(), 2)
    follower = asyncio.create_task(auth_setup.verify_and_provision("shared"))
    await asyncio.sleep(0)
    try:
        assert auth_setup._verify_provision_inflight["shared"].waiters == 2
        await inbound.put({"type": "http.disconnect"})
        await asyncio.wait_for(peer, 2)
        assert gate._in_flight == 0 and not cancelled and not sent
        assert auth_setup._verify_provision_inflight["shared"].waiters == 1
        release.set()
        user, _ = await follower
        assert user.id == "shared" and calls == 1
    finally:
        release.set()
        await asyncio.gather(peer, follower, return_exceptions=True)
        await drain_refreshes()


@pytest.mark.asyncio
async def test_last_disconnected_waiter_cancels_work_but_keeps_capacity_through_cleanup(
    monkeypatch,
):
    reset_refresh_state(monkeypatch)
    monkeypatch.setattr(auth_setup, "_VERIFY_PROVISION_REFRESH_CAPACITY", 1)
    started, cancelling, cleanup = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def verify(token):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelling.set()
            await cleanup.wait()

    monkeypatch.setattr(auth_setup, "_auth", SimpleNamespace(verify=verify))

    async def downstream(scope, receive, send):
        await auth_setup.verify_and_provision("cancelled")

    gate = AuthBridgeAdmission(downstream, capacity=1)
    inbound = asyncio.Queue()
    await inbound.put({"type": "http.request", "body": b"", "more_body": False})

    async def send(message):
        pytest.fail("disconnected request received a response")

    peer = asyncio.create_task(
        gate(
            {"type": "http", "path": "/api/internal/whoami", "method": "GET"},
            inbound.get,
            send,
        )
    )
    try:
        await asyncio.wait_for(started.wait(), 2)
        await inbound.put({"type": "http.disconnect"})
        await asyncio.wait_for(peer, 2)
        await asyncio.wait_for(cancelling.wait(), 2)
        assert gate._in_flight == 0
        assert len(auth_setup._verify_provision_inflight) == 1
        with pytest.raises(auth_setup.AuthRefreshBusy):
            await auth_setup.verify_and_provision("new-token")
    finally:
        cleanup.set()
        await asyncio.gather(peer, return_exceptions=True)
        await drain_refreshes()
    assert not auth_setup._verify_provision_inflight
