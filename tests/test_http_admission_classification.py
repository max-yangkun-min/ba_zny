"""Fast ASGI coverage for pool priority and bypass paths, without an app factory."""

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
        "/api/work",
    ):
        assert request_class({"method": "OPTIONS", "path": path}) == "control"
    for method, path, expected in (
        ("GET", "/api/auth/me", "auth"),
        ("POST", "/api/auth/extension/session-token", "auth"),
        ("GET", "/api/authentic", "ordinary"),
        ("GET", "/socket.io", None),
        ("POST", "/socket.io/", None),
        ("OPTIONS", "/socket.io/", None),
        ("POST", "/api/internal/socket/connect", None),
        ("GET", "/socket.io-other", "ordinary"),
        ("GET", "/api/sessions/s/browser/stream", "ordinary"),
        ("POST", "/api/browser-extension/sessions/s/stop", "control"),
    ):
        assert request_class({"method": method, "path": path}) == expected


@pytest.mark.asyncio
async def test_socket_paths_bypass_admission_when_pools_have_no_capacity():
    pools = HTTPBudgets({"ordinary": Limits(0, None), "control": Limits(0, None)})

    async def downstream(scope, receive, send):
        assert not scope.get("state")
        await JSONResponse({"ok": True})(scope, receive, send)

    app = HTTPAdmission(downstream, budgets=pools, rejection_app=overload_response())
    assert await invoke(app, "GET", "/socket.io") == 200
    assert await invoke(app, "OPTIONS", "/socket.io/") == 200
    assert await invoke(app, "POST", "/api/internal/socket/connect") == 200
    assert not pools.active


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
        )
        assert pools._rejections == {"control.global": 1}
        assert sum(pools.active.values()) == 0
    finally:
        pools.flush_rejections()
