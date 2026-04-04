from __future__ import annotations

from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.tui.event_bridge import ControlEvent, FORWARDED_CONTROL_EVENTS, TextualEventBridge


class _FakeApp:
    def __init__(self) -> None:
        self.messages: list[Any] = []

    def call_from_thread(self, callback: Any, message: Any) -> None:
        callback(message)

    def post_message(self, message: Any) -> None:
        self.messages.append(message)


@pytest.mark.parametrize("event_type", sorted(FORWARDED_CONTROL_EVENTS))
def test_textual_event_bridge_forwards_control_events(event_type: str) -> None:
    app = _FakeApp()
    bridge = TextualEventBridge(app)

    payload: dict[str, Any] = {"loop_name": "root"}

    bridge.on_event(Event(type=event_type, session_id="session-1", payload=payload))

    control_events = [
        message
        for message in app.messages
        if isinstance(message, ControlEvent) and message.event.type == event_type
    ]
    assert len(control_events) == 1
