from __future__ import annotations

from typing import Any

import pytest
import socketio

from blade_agent.server import socketio_handlers
from blade_agent.server import socket_session_route_proxy


@pytest.mark.asyncio
async def test_chat_append_proxies_to_session_owner_before_local_downgrade(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []
    calls: list[dict[str, object]] = []

    class FakeSocketSessionRouteProxy:
        async def chat_append(
            self,
            *,
            sio: socketio.AsyncServer,
            sid: str,
            payload: dict[str, Any],
            session_id: str,
            service_url: str,
        ) -> None:
            calls.append(
                {
                    "sid": sid,
                    "payload": payload,
                    "session_id": session_id,
                    "service_url": service_url,
                }
            )

    monkeypatch.setattr(socketio_handlers, "_require_session_owner", _return_true)
    monkeypatch.setattr(socketio_handlers, "_license_ok", _return_true)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        lambda session_id: (False, "http://localhost:8022"),
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_socket_session_route_proxy",
        FakeSocketSessionRouteProxy(),
    )

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:append"](
        "sid-1",
        {"session_id": "session01", "message": "补充说明"},
    )

    assert calls == [
        {
            "sid": "sid-1",
            "payload": {"session_id": "session01", "message": "补充说明"},
            "session_id": "session01",
            "service_url": "http://localhost:8022",
        }
    ]
    assert background_sessions == {}
    assert not any(event == "system:error" for event, _ in emitted)


async def _return_true(*_args: object, **_kwargs: object) -> bool:
    return True


@pytest.mark.asyncio
async def test_internal_route_proxy_declares_server_identity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    connected: dict[str, object] = {}

    class FakeClient:
        connected = False

        def on(self, event: str, handler: Any) -> None:
            del event, handler

        async def connect(self, service_url: str, **kwargs: object) -> None:
            connected.update(service_url=service_url, **kwargs)
            self.connected = True

    class FakeSio:
        async def get_session(self, sid: str) -> dict[str, str]:
            assert sid == "sid-1"
            return {"auth_token": "token-1"}

    fake_client = FakeClient()
    monkeypatch.setattr(socket_session_route_proxy.socketio, "AsyncClient", lambda **_: fake_client)
    proxy = socket_session_route_proxy.SocketSessionRouteProxy()

    await proxy._ensure_route(  # noqa: SLF001 - 验证内部代理握手身份
        sio=FakeSio(),  # type: ignore[arg-type]
        sid="sid-1",
        session_id="session01",
        service_url="http://ba-2:8020",
    )

    assert connected["auth"] == {
        "token": "token-1",
        "sdk": "blade-server",
        "sdk_version": "development",
    }
