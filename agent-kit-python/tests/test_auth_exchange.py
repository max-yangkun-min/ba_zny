"""服务端用一次性 code 换 PAT。"""

import httpx
import pytest

from blade_agent_kit import exchange_code
from blade_agent_kit.errors import BladeAuthError


def _patch_transport(monkeypatch, handler) -> dict:
    """把 httpx 换成内存 transport，记录实际发出的请求。"""
    seen: dict = {}
    original_init = httpx.AsyncClient.__init__

    def init(self, *args, **kwargs):  # noqa: ANN001, ANN202
        def capture(request: httpx.Request) -> httpx.Response:
            seen["request"] = request
            return handler(request)

        kwargs["transport"] = httpx.MockTransport(capture)
        original_init(self, *args, **kwargs)

    monkeypatch.setattr(httpx.AsyncClient, "__init__", init)
    return seen


@pytest.mark.asyncio
async def test_exchange_code_sends_origin_and_snake_case_fields(monkeypatch) -> None:
    seen = _patch_transport(
        monkeypatch,
        lambda _request: httpx.Response(
            200,
            json={
                "access_token": "sk-blade-v3-abc",
                "token_type": "Bearer",
                "user": {"id": "u1", "username": "alice"},
            },
        ),
    )

    result = await exchange_code(
        "http://blade.test:8020/",
        code="one-time",
        state="state-value",
        client_origin="http://192.168.1.9:5173",
    )

    assert result.access_token == "sk-blade-v3-abc"
    assert result.user["username"] == "alice"
    request = seen["request"]
    assert str(request.url) == "http://blade.test:8020/api/auth/sdk/token"
    # 浏览器会自动带 Origin，服务端不会；缺了后端报 missing_request_origin
    assert request.headers["origin"] == "http://192.168.1.9:5173"
    assert request.headers["x-blade-client"] == "agent-kit-python"
    import json

    assert json.loads(request.content) == {
        "code": "one-time",
        "state": "state-value",
        "client_origin": "http://192.168.1.9:5173",
    }


@pytest.mark.asyncio
async def test_exchange_code_reports_server_detail(monkeypatch) -> None:
    _patch_transport(
        monkeypatch,
        lambda _request: httpx.Response(503, json={"detail": "pat_unavailable"}),
    )

    with pytest.raises(BladeAuthError, match="pat_unavailable"):
        await exchange_code(
            "http://blade.test:8020",
            code="one-time",
            state="state-value",
            client_origin="http://192.168.1.9:5173",
        )
