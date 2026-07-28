from __future__ import annotations

import asyncio

from blade_agent.server.daemon_registry import DaemonRegistry


class _FakeWebSocket:
    def __init__(self) -> None:
        self.last_sent: dict | None = None
        self.close_calls: list[tuple[int, str]] = []

    async def send_json(self, data: dict) -> None:
        self.last_sent = data

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.close_calls.append((code, reason or ""))


def test_stale_unregister_does_not_remove_reconnected_daemon() -> None:
    registry = DaemonRegistry()
    old = registry.register(
        "dmi_1",
        "u1",
        _FakeWebSocket(),
        api_url="http://192.168.122.1:8020",
    )
    new = registry.register(
        "dmi_1",
        "u1",
        _FakeWebSocket(),
        api_url="https://ba.example.com",
    )

    assert old.conn_id != new.conn_id
    assert registry.get("dmi_1") is new
    assert new.api_url == "https://ba.example.com"

    assert registry.unregister("dmi_1", conn_id=old.conn_id) is None
    assert registry.get("dmi_1") is new
    assert registry.get_user_online_daemons("u1") == ["dmi_1"]

    assert registry.unregister("dmi_1", conn_id=new.conn_id) == "u1"
    assert registry.get("dmi_1") is None
    assert registry.get_user_online_daemons("u1") == []


def test_disconnect_user_daemons_closes_and_unregisters_only_that_user() -> None:
    registry = DaemonRegistry()
    ws1 = _FakeWebSocket()
    ws2 = _FakeWebSocket()
    ws_other = _FakeWebSocket()
    registry.register("dmi_1", "u1", ws1)
    registry.register("dmi_2", "u1", ws2)
    other = registry.register("dmi_other", "u2", ws_other)

    count = asyncio.run(registry.disconnect_user_daemons("u1", reason="daemon key revoked"))

    assert count == 2
    assert registry.get_user_online_daemons("u1") == []
    assert registry.get("dmi_1") is None
    assert registry.get("dmi_2") is None
    assert ws1.close_calls == [(4002, "daemon key revoked")]
    assert ws2.close_calls == [(4002, "daemon key revoked")]
    assert registry.get("dmi_other") is other
    assert ws_other.close_calls == []
