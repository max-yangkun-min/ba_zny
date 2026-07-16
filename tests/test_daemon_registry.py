from __future__ import annotations

from blade_agent.server.daemon_registry import DaemonRegistry


class _FakeWebSocket:
    async def send_json(self, data: dict) -> None:
        self.last_sent = data


def test_stale_unregister_does_not_remove_reconnected_daemon() -> None:
    registry = DaemonRegistry()
    old = registry.register("dmi_1", "u1", _FakeWebSocket())
    new = registry.register("dmi_1", "u1", _FakeWebSocket())

    assert old.conn_id != new.conn_id
    assert registry.get("dmi_1") is new

    assert registry.unregister("dmi_1", conn_id=old.conn_id) is None
    assert registry.get("dmi_1") is new
    assert registry.get_user_online_daemons("u1") == ["dmi_1"]

    assert registry.unregister("dmi_1", conn_id=new.conn_id) == "u1"
    assert registry.get("dmi_1") is None
    assert registry.get_user_online_daemons("u1") == []
