"""Fast ASGI coverage for pool priority and wrapper ownership, without an app factory."""

import pytest
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import JSONResponse

from blade_agent.server.http_admission import (
    HTTPAdmission,
    HTTPBudgets,
    Limits,
    overload_response,
    request_class,
)


async def invoke(app, method, path, headers=()):
    messages = []

    async def receive():
        raise AssertionError("these requests do not consume a body")

    async def send(message):
        messages.append(message)

    await app(
        {"type": "http", "method": method, "path": path, "headers": list(headers)},
        receive,
        send,
    )
    return messages[0]["status"]


def test_pool_priority_and_path_boundaries():
    for path in (
        "/api/auth",
        "/api/auth/me",
        "/socket.io",
        "/socket.io/",
        "/api/internal/whoami/",
        "/api/work",
    ):
        assert request_class({"method": "OPTIONS", "path": path}) == "control"
    for method, path, expected in (
        ("GET", "/api/internal/whoami/", None),
        ("GET", "/api/auth/me", "auth"),
        ("POST", "/api/auth/extension/session-token", "auth"),
        ("GET", "/api/authentic", "ordinary"),
        ("GET", "/socket.io", "transport"),
        ("POST", "/socket.io/", "transport"),
        ("GET", "/socket.io-other", "ordinary"),
        ("GET", "/api/sessions/s/browser/stream", "ordinary"),
        ("POST", "/api/browser-extension/sessions/s/stop", "control"),
    ):
        assert request_class({"method": method, "path": path}) == expected


@pytest.mark.asyncio
async def test_options_use_control_with_real_dispatch_shape_and_nested_wrappers():
    for dispatches_socketio in (True, False):
        pools = HTTPBudgets(
            {
                "ordinary": Limits(1, 1),
                "control": Limits(1, 1),
                "auth": Limits(0, None),
                "transport": Limits(0, None),
            }
        )
        calls = []

        async def leaf(scope, receive, send):
            calls.append(
                {group: count for group, count in pools.active.items() if count}
            )
            await JSONResponse({"ok": True})(scope, receive, send)

        inner = HTTPAdmission(leaf, budgets=pools, rejection_app=overload_response())

        async def dispatcher(scope, receive, send):
            path = scope["path"]
            # Socket.IO handles its paths itself, bypassing FastAPI's inner wrapper.
            if dispatches_socketio and (
                path == "/socket.io" or path.startswith("/socket.io/")
            ):
                await leaf(scope, receive, send)
            else:
                await inner(scope, receive, send)

        outer = HTTPAdmission(
            dispatcher,
            budgets=pools,
            rejection_app=overload_response(),
            socketio_only=True,
        )
        try:
            for path in (
                "/api/auth/me",
                "/socket.io/",
                "/api/internal/whoami",
                "/api/work",
            ):
                assert await invoke(outer, "OPTIONS", path) == 200
                assert calls[-1] == {
                    "control": 1
                }  # Neither skipped nor double charged.
                assert sum(pools.active.values()) == 0
            for path in ("/api/auth/me", "/socket.io/"):
                before = len(calls)
                assert await invoke(outer, "GET", path) == 429
                assert len(calls) == before
            assert await invoke(outer, "GET", "/api/internal/whoami") == 200
            assert calls[-1] == {}  # GET still belongs exclusively to the B1 bridge.
            held = pools.begin("control", "other")
            assert held is not None
            try:
                for path in ("/api/auth/me", "/socket.io/", "/api/internal/whoami"):
                    before = len(calls)
                    assert await invoke(outer, "OPTIONS", path) == 429
                    assert len(calls) == before
            finally:
                held.close()
        finally:
            pools.flush_rejections()


@pytest.mark.asyncio
async def test_existing_cors_can_answer_preflight_without_entering_busy_business():
    pools = HTTPBudgets({"control": Limits(0, None)})

    async def business(scope, receive, send):
        raise AssertionError("saturated control must not enter business")

    rejection = CORSMiddleware(
        overload_response(),
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Retry-After"],
    )
    app = HTTPAdmission(business, budgets=pools, rejection_app=rejection)
    try:
        assert (
            await invoke(
                app,
                "OPTIONS",
                "/api/auth/me",
                (
                    (b"origin", b"https://client.example"),
                    (b"access-control-request-method", b"GET"),
                ),
            )
            == 200
        )  # Preserve CORSMiddleware's own preflight response, not a new policy.
        assert pools._rejections == {"control.global": 1}
        assert sum(pools.active.values()) == 0
    finally:
        pools.flush_rejections()
