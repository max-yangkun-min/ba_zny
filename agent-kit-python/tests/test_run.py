from __future__ import annotations

from collections.abc import AsyncIterator

import pytest

from blade_agent_kit.client import BladeAgentClient
from blade_agent_kit.errors import BladeChatError
from blade_agent_kit.events import ChatEnd, Event, SystemError
from blade_agent_kit.types import RunOptions


class FakeSocket:
    def __init__(self, events: list[Event]) -> None:
        self.events = events

    def chat(self, session_id: str, payload: dict[str, object]) -> AsyncIterator[Event]:
        del session_id, payload

        async def _iter() -> AsyncIterator[Event]:
            for event in self.events:
                yield event

        return _iter()


@pytest.mark.asyncio
async def test_run_raises_on_system_error_without_chat_end() -> None:
    client = BladeAgentClient("http://test", token="sk-test")
    client._socket = FakeSocket(  # type: ignore[assignment]
        [
            SystemError(
                message="Session already has an active chat",
                session_id="session-1",
                raw={"message": "Session already has an active chat", "session_id": "session-1"},
            )
        ]
    )

    with pytest.raises(BladeChatError, match="active chat"):
        await client.run("session-1", "hello", RunOptions(timeout_secs=1))


@pytest.mark.asyncio
async def test_run_returns_chat_end_result() -> None:
    client = BladeAgentClient("http://test", token="sk-test")
    client._socket = FakeSocket(  # type: ignore[assignment]
        [
            ChatEnd(
                session_id="session-1",
                status="completed",
                result={"result": "done"},
                finish_reason="completed",
                raw={"session_id": "session-1", "status": "completed", "chat_run_id": "run-1"},
            )
        ]
    )

    result = await client.run("session-1", "hello", RunOptions(timeout_secs=1))

    assert result.chat_run_id == "run-1"
    assert result.result == {"result": "done"}
