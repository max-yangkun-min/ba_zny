import pytest

from blade_agent.server import bridge as bridge_module


class _FakeSocketServer:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, object], str | None]] = []

    async def emit(
        self,
        event: str,
        payload: dict[str, object],
        room: str | None = None,
    ) -> None:
        self.emitted.append((event, payload, room))


@pytest.mark.asyncio
async def test_session_created_carries_list_item_and_degrades_to_id(monkeypatch) -> None:
    """session:created 带上与列表项同形的会话；读不到时退回只带 session_id 的旧载荷。"""
    sio = _FakeSocketServer()
    monkeypatch.setattr(
        bridge_module,
        "_load_created_session",
        lambda user_id, session_id: {"id": session_id, "user_id": user_id, "intent": "新对话"},
    )
    await bridge_module.broadcast_session_created(sio, "u1", "s1")

    def _unreadable(_user_id: str, _session_id: str) -> None:
        raise RuntimeError("index unavailable")

    monkeypatch.setattr(bridge_module, "_load_created_session", _unreadable)
    await bridge_module.broadcast_session_created(sio, "u1", "s2")

    assert sio.emitted == [
        (
            "session:created",
            {"session_id": "s1", "session": {"id": "s1", "user_id": "u1", "intent": "新对话"}},
            "user:u1",
        ),
        ("session:created", {"session_id": "s2"}, "user:u1"),
    ]
