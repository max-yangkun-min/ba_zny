from __future__ import annotations

import asyncio

import httpx
import pytest
from fastapi import Depends, FastAPI
from starlette.responses import JSONResponse, StreamingResponse

from blade_agent.server import app as app_module, api_key_middleware, auth_setup, deps
from blade_agent.server.auth import UserDB
from blade_agent.server.http_admission import (
    HTTPAdmission,
    HTTPBudgets,
    Limits,
    overload_response,
    request_class,
)
from blade_auth_client import CasdoorClaims


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def build_app(tmp_path, monkeypatch):
    pools = HTTPBudgets(
        {
            "ordinary": Limits(3, 1),
            "control": Limits(1, 1),
            "auth": Limits(1, None),
            "transport": Limits(1, None),
        }
    )
    monkeypatch.setattr(app_module, "HTTPBudgets", lambda: pools)
    (tmp_path / "skills").mkdir()
    (tmp_path / "workspace").mkdir()
    app = app_module.create_app(
        workspace=tmp_path / "workspace", skills_path=tmp_path / "skills"
    )
    inner = app
    while not isinstance(inner, FastAPI):
        inner = getattr(inner, "other_asgi_app", None) or inner.app
    return app, inner, pools


@pytest.mark.asyncio
@pytest.mark.parametrize("credential", ["bearer", "cookie", "query", "pat"])
@pytest.mark.parametrize(
    "stop_route",
    [
        "/api/sessions/{session_id}/stop",
        "/api/browser-extension/sessions/{session_id}/stop",
    ],
)
async def test_verified_user_flood_leaves_other_user_and_stop_capacity(
    tmp_path, monkeypatch, auth_harness, credential, stop_route
):
    app, inner, pools = build_app(tmp_path, monkeypatch)
    entered, release = asyncio.Event(), asyncio.Event()
    blocking = True

    @inner.get("/api/admission-test")
    async def work(user_id: str = Depends(deps.get_current_user_id_with_query_token)):
        if user_id == "flood" and blocking:
            entered.set()
            await release.wait()
        return {"user_id": user_id}

    inner.router.routes.insert(0, inner.router.routes.pop())

    # Replace only the stop action's body; keep its real URL class and auth dependency.
    @inner.post(stop_route)
    async def stop(user_id: str = Depends(deps.get_current_user_id_with_query_token)):
        return {"user_id": user_id}

    inner.router.routes.insert(0, inner.router.routes.pop())
    tokens = {
        name: auth_harness.issue_token(sub=name, preferred_username=name)
        for name in ("flood", "other")
    }
    if credential == "pat":
        db: UserDB = deps.get_user_db()
        users = {name: db.ensure_casdoor_user(name, name) for name in tokens}
        tokens = {name: f"sk-blade-v3-offline-{name}" for name in tokens}

        async def verify(token):
            name = next(name for name, value in tokens.items() if value == token)
            return users[name], CasdoorClaims(sub=name)

        monkeypatch.setattr(api_key_middleware, "verify_and_provision", verify)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:

        def request(name, path="/api/admission-test", method="GET"):
            kwargs = {}
            if credential == "cookie":
                kwargs["headers"] = {
                    "Cookie": f"{auth_harness.config.cookie.name}={tokens[name]}"
                }
            elif credential == "query":
                kwargs["params"] = {"token": tokens[name]}
            else:
                kwargs["headers"] = {"Authorization": f"Bearer {tokens[name]}"}
            kwargs.setdefault("headers", {}).update(
                {"X-User-ID": "other", "Origin": "https://client.example"}
            )
            return client.request(method, path, **kwargs)

        first = asyncio.create_task(request("flood"))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            assert pools.users == {("ordinary", "flood"): 1}
            rejected = await request("flood")
            assert rejected.status_code == 429
            assert rejected.headers["retry-after"] == "1"
            assert rejected.headers.get_list("access-control-allow-origin") == [
                "https://client.example"
            ]
            assert rejected.headers["access-control-allow-credentials"] == "true"
            assert (
                "retry-after"
                in rejected.headers["access-control-expose-headers"].lower()
            )
            assert (await request("other")).json() == {"user_id": "other"}
            assert (
                await request("flood", stop_route.format(session_id="test"), "POST")
            ).status_code == 200
            assert (await client.get("/api/version")).status_code == 200
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
            assert not pools.users
            assert sum(pools.active.values()) == 0
            blocking = False
            assert (await request("flood")).status_code == 200
        finally:
            release.set()
            await asyncio.gather(first, return_exceptions=True)


@pytest.mark.asyncio
async def test_streaming_body_holds_user_slot_until_completion(
    tmp_path, monkeypatch, auth_harness
):
    app, inner, pools = build_app(tmp_path, monkeypatch)
    body_started, finish_body = asyncio.Event(), asyncio.Event()

    @inner.get("/api/admission-stream")
    async def stream(user_id: str = Depends(deps.get_current_user_id)):
        async def body():
            yield b"first"
            body_started.set()
            await finish_body.wait()
            yield b"last"

        return StreamingResponse(body())

    inner.router.routes.insert(0, inner.router.routes.pop())

    token = auth_harness.issue_token(
        sub="stream-user", preferred_username="stream-user"
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        headers = {"Authorization": f"Bearer {token}"}
        first = asyncio.create_task(
            client.get("/api/admission-stream", headers=headers)
        )
        try:
            await asyncio.wait_for(body_started.wait(), 2)
            assert (
                await client.get("/api/admission-stream", headers=headers)
            ).status_code == 429
            finish_body.set()
            assert (await first).content == b"firstlast"
            assert not pools.users
            assert sum(pools.active.values()) == 0
        finally:
            finish_body.set()
            await asyncio.gather(first, return_exceptions=True)


@pytest.mark.asyncio
async def test_socketio_http_is_bounded_but_real_websocket_is_not_http_in_flight():
    started, release = asyncio.Event(), asyncio.Event()
    websocket_calls = 0

    async def downstream(scope, receive, send):
        nonlocal websocket_calls
        if scope["type"] == "websocket":
            websocket_calls += 1
            return
        started.set()
        await release.wait()
        await JSONResponse({"ok": True})(scope, receive, send)

    pools = HTTPBudgets({"transport": Limits(1, None)})
    app = HTTPAdmission(
        downstream,
        budgets=pools,
        rejection_app=overload_response(),
        socketio_only=True,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        first = asyncio.create_task(client.get("/socket.io/?transport=polling"))
        try:
            await asyncio.wait_for(started.wait(), 2)
            assert (
                await client.get(
                    "/socket.io/?transport=polling", headers={"Upgrade": "websocket"}
                )
            ).status_code == 429
            await app({"type": "websocket", "path": "/socket.io/"}, None, None)
            assert websocket_calls == 1
            assert pools.active == {"transport": 1}
        finally:
            release.set()
            await first
        assert pools.active == {"transport": 0}


@pytest.mark.asyncio
async def test_rejection_logs_are_batched_and_user_samples_are_bounded(
    caplog, monkeypatch
):
    import json
    from types import SimpleNamespace

    pools = HTTPBudgets()
    scheduled = []
    loop = asyncio.get_running_loop()
    original = loop.call_later

    def schedule(delay, callback, *args, **kwargs):
        if callback == pools.flush_rejections:
            scheduled.append((delay, callback))
            return SimpleNamespace(cancel=lambda: None)
        return original(delay, callback, *args, **kwargs)

    monkeypatch.setattr(loop, "call_later", schedule)
    for i in range(100):
        pools.rejected("ordinary", f"user-{i}", route_family="ls")
    timer = pools._log_timer
    for _ in range(1000):
        pools.rejected("ordinary", "user-0", route_family="ls")
    assert pools._log_timer is timer
    assert len(pools._samples) == 32
    assert not caplog.records
    assert len(scheduled) == 1 and scheduled[0][0] == 10
    scheduled[0][1]()  # Timer fires after the burst, without another rejection.
    records = [
        record
        for record in caplog.records
        if "http_admission_rejected" in record.message
    ]
    assert len(records) == 1
    report = json.loads(records[0].message.split(" ", 1)[1])
    assert report["counts"] == {"ordinary.user": 1100}
    assert report["omitted_sample_events"] == 68
    assert {row["route"] for row in report["samples"]} == {"ls"}
    assert {row["user_id"]: row["count"] for row in report["samples"]}["user-0"] == 1001
    assert not pools._samples and pools._log_timer is None


@pytest.mark.asyncio
async def test_early_rejections_log_fixed_route_families_not_private_paths(caplog):
    import json

    pools = HTTPBudgets({"ordinary": Limits(0, 1)})

    async def never(scope, receive, send):
        pytest.fail("rejected request reached authentication")

    app = HTTPAdmission(never, budgets=pools, rejection_app=overload_response())
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        for path in (
            "/api/sessions/private-session/app-cli",
            "/api/sessions/private-session/app-mirror/health",
            "/api/sessions/private-session/ls/private-file",
            "/api/observability/status",
        ):
            assert (await client.get(path)).status_code == 429
    pools.flush_rejections()
    report = json.loads(caplog.records[-1].message.split(" ", 1)[1])
    assert {row["route"] for row in report["samples"]} == {
        "app-cli",
        "app-mirror-health",
        "ls",
        "observability",
    }
    summary = caplog.records[-1].message
    assert "private-session" not in summary and "private-file" not in summary


@pytest.mark.asyncio
async def test_docker_health_uses_bounded_control_capacity(tmp_path, monkeypatch):
    app, _, pools = build_app(tmp_path, monkeypatch)
    ordinary = [pools.begin("ordinary", "other") for _ in range(3)]
    assert all(ordinary)
    control = None
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            assert (await client.get("/api/health")).json()["status"] == "ok"
            # Neither a health subpath nor another method receives this reserve.
            assert (await client.get("/api/health/runtime")).status_code == 429
            assert (await client.post("/api/health")).status_code == 429
            control = pools.begin("control", "other")
            assert control is not None
            saturated = await client.get("/api/health")
            assert saturated.status_code == 429
            assert saturated.headers["retry-after"] == "1"
            for cookie in (None, "present=1"):
                headers = {"Origin": "https://client.example"}
                if cookie:
                    headers["Cookie"] = cookie
                rejected = await client.get("/api/health", headers=headers)
                assert rejected.status_code == 429
                assert rejected.headers.get_list("access-control-allow-origin") == [
                    "https://client.example"
                ]
                assert rejected.headers["access-control-allow-credentials"] == "true"
                assert (
                    "retry-after"
                    in rejected.headers["access-control-expose-headers"].lower()
                )
    finally:
        for lease in [*ordinary, control]:
            if lease is not None:
                lease.close()
        pools.flush_rejections()


@pytest.mark.parametrize(
    ("method", "path", "expected"),
    [
        ("GET", "/api/health", "control"),
        ("POST", "/api/health", "ordinary"),
        ("GET", "/api/health/runtime", "ordinary"),
        ("POST", "/api/browser-extension/sessions/s1/stop", "control"),
        ("GET", "/api/browser-extension/sessions/s1/stop", "ordinary"),
        ("POST", "/api/browser-extension/sessions/s1/stop/extra", "ordinary"),
        ("POST", "/api/unknown/s1/stop", "ordinary"),
    ],
)
def test_health_and_extension_control_routes_are_exact(method, path, expected):
    assert request_class({"type": "http", "path": path, "method": method}) == expected


@pytest.mark.asyncio
async def test_verified_user_is_charged_before_slow_license_check(
    tmp_path, monkeypatch, auth_harness
):
    from blade_agent.server import auth_setup

    app, inner, pools = build_app(tmp_path, monkeypatch)
    started, release = asyncio.Event(), asyncio.Event()
    tokens = {
        user: auth_harness.issue_token(sub=user, preferred_username=user)
        for user in ("license-flood", "license-other")
    }
    checks = []

    async def slow_license(token):
        checks.append(token)
        if token == tokens["license-flood"]:
            started.set()
            await release.wait()

    monkeypatch.setattr(auth_setup, "enforce_license", slow_license)

    @inner.get("/api/admission-license-test")
    async def work(user_id: str = Depends(deps.get_current_user_id)):
        return {"user_id": user_id}

    inner.router.routes.insert(0, inner.router.routes.pop())
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:

        async def request(user):
            return await client.get(
                "/api/admission-license-test",
                headers={"Authorization": f"Bearer {tokens[user]}"},
            )

        first = asyncio.create_task(request("license-flood"))
        try:
            await asyncio.wait_for(started.wait(), 2)
            assert pools.users == {("ordinary", "license-flood"): 1}
            rejected = await asyncio.wait_for(request("license-flood"), 2)
            assert rejected.status_code == 429
            assert checks == [tokens["license-flood"]]
            assert (await request("license-other")).status_code == 200
            release.set()
            assert (await first).status_code == 200
            assert not pools.users
        finally:
            release.set()
            await asyncio.gather(first, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("companion", ["none", "cookie", "jwt-bearer", "key-bearer"])
async def test_template_query_key_charges_resource_user_before_hub_io(
    tmp_path, monkeypatch, auth_harness, companion
):
    from blade_agent.server.routes import app_dev_templates

    app, _, pools = build_app(tmp_path, monkeypatch)
    store, user_db = deps.get_api_key_store(), deps.get_user_db()
    keys = {}
    for user in ("media-a", "media-b", "media-c"):
        user_db.ensure_casdoor_user(user, user)
        token = auth_setup.get_auth()._pat.issue(CasdoorClaims(sub=user, preferred_username=user))
        keys[user] = store.create_with_plaintext(user, "media", token)[1]
    other_jwt = auth_harness.issue_token(sub="media-b", preferred_username="media-b")
    headers = {}
    if companion == "cookie":
        headers["Cookie"] = f"{auth_harness.config.cookie.name}={other_jwt}"
    elif companion == "jwt-bearer":
        headers["Authorization"] = f"Bearer {other_jwt}"
    elif companion == "key-bearer":
        headers["Authorization"] = f"Bearer {keys['media-b']}"
    # Simulate B's already-full quota: it must not change media's established
    # query-key A precedence, even though a supplied header key is still verified.
    held_b = pools.begin("ordinary", "other")
    assert held_b is not None and held_b.admit("media-b")
    started, release = asyncio.Event(), asyncio.Event()
    hub_users = []

    async def hub_headers(user_id, bearer_token=None):
        hub_users.append(user_id)
        if user_id == "media-a":
            started.set()
            await release.wait()
        return {"X-Test-User": user_id}

    monkeypatch.setattr(app_dev_templates, "_hub_headers", hub_headers)
    monkeypatch.setattr(
        app_dev_templates,
        "fetch_hub_template_media",
        lambda _template, _path, _range, auth: (
            auth["X-Test-User"].encode(),
            200,
            "image/png",
            {},
        ),
    )
    path = "/api/app-dev/templates/owner/demo/media/cover.png"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:

        async def request(user, request_headers=None):
            return await client.get(
                path,
                params={"token": keys[user]},
                headers=headers if request_headers is None else request_headers,
            )

        first = asyncio.create_task(request("media-a"))
        try:
            await asyncio.wait_for(started.wait(), 2)
            assert pools.users == {
                ("ordinary", "media-b"): 1,
                ("ordinary", "media-a"): 1,
            }
            rejected = await asyncio.wait_for(request("media-a"), 2)
            assert rejected.status_code == 429
            assert hub_users == ["media-a"]
            other = await request("media-c")
            assert other.status_code == 200 and other.content == b"media-c"
            # Query-key precedence never made an invalid header key acceptable.
            invalid = await request(
                "media-c", {"Authorization": "Bearer sk-blade-missing"}
            )
            assert invalid.status_code == 401
            assert hub_users == ["media-a", "media-c"]
            release.set()
            completed = await first
            assert completed.status_code == 200 and completed.content == b"media-a"
            assert pools.users == {("ordinary", "media-b"): 1}
            if companion == "key-bearer":
                from blade_agent.server.auth_setup import AuthRefreshBusy

                async def busy_verify(_token):
                    raise AuthRefreshBusy()

                monkeypatch.setattr(
                    api_key_middleware, "verify_and_provision", busy_verify
                )
                busy = await client.get(
                    path,
                    params={"token": "sk-blade-v3-query-busy"},
                    headers={**headers, "Origin": "https://client.example"},
                )
                assert busy.status_code == 429 and busy.headers["retry-after"] == "1"
                assert (
                    busy.headers["access-control-allow-origin"]
                    == "https://client.example"
                )
                assert "set-cookie" not in busy.headers
                assert pools.users == {("ordinary", "media-b"): 1}
                assert pools.active["ordinary"] == 1
                assert hub_users == ["media-a", "media-c"]
                monkeypatch.setattr(api_key_middleware, "verify_and_provision", auth_setup.verify_and_provision)
                held_b.close()
                # Ordinary JWT query handling still gives an already-verified
                # header API key priority through authenticate_request's state.
                jwt_query = auth_harness.issue_token(
                    sub="media-a", preferred_username="media-a"
                )
                response = await client.get(
                    path, params={"token": jwt_query}, headers=headers
                )
                assert response.status_code == 200 and response.content == b"media-b"
                assert hub_users == ["media-a", "media-c", "media-b"]
        finally:
            release.set()
            await asyncio.gather(first, return_exceptions=True)
            held_b.close()
            pools.flush_rejections()
