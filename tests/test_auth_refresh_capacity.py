from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

import httpx
import pytest
from blade_auth_client import CasdoorClaims
from starlette.responses import JSONResponse

from blade_agent.server import auth_setup, app as app_module, deps
from blade_agent.server.auth_bridge_admission import AuthBridgeAdmission


def reset_refresh_state(monkeypatch):
    monkeypatch.setattr(auth_setup, "_verify_provision_cache", {})
    monkeypatch.setattr(auth_setup, "_verify_provision_inflight", {})


async def drain_refreshes():
    tasks = [work.task for work in auth_setup._verify_provision_inflight.values()]
    if tasks:
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 2)


@pytest.mark.asyncio
async def test_stale_pat_http_responses_do_not_create_unbounded_refreshes(
    tmp_path, monkeypatch
):
    reset_refresh_state(monkeypatch)
    (tmp_path / "skills").mkdir()
    (tmp_path / "workspace").mkdir()
    app = app_module.create_app(
        workspace=tmp_path / "workspace", skills_path=tmp_path / "skills"
    )
    auth = auth_setup.get_auth()
    release = asyncio.Event()
    calls = []

    async def verify(token):
        calls.append(token)
        await release.wait()
        return CasdoorClaims(sub=token, preferred_username=token)

    monkeypatch.setattr(auth, "verify", verify)
    now = time.monotonic()
    for i in range(24):
        token = f"sk-blade-v3-stale-{i}"
        user = deps.get_user_db().ensure_casdoor_user(token, token)
        auth_setup._verify_provision_cache[token] = (
            auth_setup._VerifyProvisionCacheEntry(
                user=user,
                claims=CasdoorClaims(sub=token),
                fresh_until=now - 1,
                stale_until=now + 60,
            )
        )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        try:
            for i in range(24):
                response = await client.get(
                    "/api/internal/whoami",
                    headers={"Authorization": f"Bearer sk-blade-v3-stale-{i}"},
                )
                assert response.status_code == 200
            assert len(calls) == len(auth_setup._verify_provision_inflight) == 20
            skipped = auth_setup._verify_provision_cache["sk-blade-v3-stale-23"]
            assert skipped.fresh_until == now - 1 and skipped.stale_until == now + 60
            rejected = await client.get(
                "/api/internal/whoami",
                headers={"Authorization": "Bearer sk-blade-v3-cold"},
            )
            assert (
                rejected.status_code == 429 and rejected.headers["retry-after"] == "1"
            )
            assert len(calls) == 20
            for cookie in (None, "present=1"):
                headers = {
                    "Authorization": "Bearer sk-blade-v3-cold",
                    "Origin": "https://client.example",
                }
                if cookie:
                    headers["Cookie"] = cookie
                rejected_api = await client.get("/api/user/api-keys", headers=headers)
                assert rejected_api.status_code == 429
                assert (
                    rejected_api.headers["access-control-allow-origin"]
                    == "https://client.example"
                )
                assert (
                    rejected_api.headers["access-control-allow-credentials"] == "true"
                )
                assert (
                    "retry-after"
                    in rejected_api.headers["access-control-expose-headers"].lower()
                )
                assert rejected_api.headers["retry-after"] == "1"
            release.set()
            await drain_refreshes()
            assert not auth_setup._verify_provision_inflight
        finally:
            release.set()
            await drain_refreshes()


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
        user, _ = await auth_setup.verify_and_provision_cached("shared")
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
    follower = asyncio.create_task(auth_setup.verify_and_provision_cached("shared"))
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
        await auth_setup.verify_and_provision_cached("cancelled")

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
            await auth_setup.verify_and_provision_cached("new-token")
    finally:
        cleanup.set()
        await asyncio.gather(peer, return_exceptions=True)
        await drain_refreshes()
    assert not auth_setup._verify_provision_inflight


@pytest.mark.asyncio
async def test_stale_background_refresh_survives_later_foreground_waiter_cancellation(
    user_db, monkeypatch
):
    reset_refresh_state(monkeypatch)
    started, release = asyncio.Event(), asyncio.Event()
    user = user_db.ensure_casdoor_user("shared", "shared")
    cached = auth_setup._VerifyProvisionCacheEntry(
        user=user,
        claims=CasdoorClaims(sub="shared"),
        fresh_until=time.monotonic() - 1,
        stale_until=time.monotonic() + 60,
    )
    auth_setup._verify_provision_cache["shared"] = cached

    async def verify(token):
        started.set()
        await release.wait()
        return CasdoorClaims(sub=token)

    async def provision(claims):
        return user

    monkeypatch.setattr(
        auth_setup, "_auth", SimpleNamespace(verify=verify, provision=provision)
    )
    assert (await auth_setup.verify_and_provision_cached("shared"))[0] == user
    await asyncio.wait_for(started.wait(), 2)
    cached.stale_until = time.monotonic() - 1
    foreground = asyncio.create_task(auth_setup.verify_and_provision_cached("shared"))
    await asyncio.sleep(0)
    try:
        work = auth_setup._verify_provision_inflight["shared"]
        assert work.background and work.waiters == 1
        foreground.cancel()
        with pytest.raises(asyncio.CancelledError):
            await foreground
        assert work.waiters == 0 and not work.task.cancelling()
    finally:
        release.set()
        await asyncio.gather(foreground, return_exceptions=True)
        await drain_refreshes()
