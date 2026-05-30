from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from typing import Any

import pytest

from blade_agent_kit.events import ChatEnd, Event, SystemError
from blade_agent_kit.headless import HeadlessError, HeadlessRunner
from blade_agent_kit.models import Session


class FakeClient:
    def __init__(self, events: list[Event], *, hang: bool = False) -> None:
        self.events = events
        self.hang = hang
        self.create_calls: list[dict[str, Any]] = []
        self.chat_calls: list[dict[str, Any]] = []
        self.stop_calls = 0

    async def create_session(self, intent: str = "", **payload: Any) -> Session:
        self.create_calls.append({"intent": intent, **payload})
        return Session(id="session-1", intent=intent, template_id=None, created_at="", raw={})

    def chat(self, session_id: str, message: str | list[dict[str, Any]], **opts: Any) -> AsyncIterator[Event]:
        self.chat_calls.append({"session_id": session_id, "message": message, **opts})

        async def _iter() -> AsyncIterator[Event]:
            finished = False
            try:
                if self.hang:
                    await asyncio.Event().wait()
                for event in self.events:
                    yield event
                    if isinstance(event, ChatEnd):
                        finished = True
            finally:
                if not finished:
                    self.stop_calls += 1

        return _iter()


@pytest.mark.asyncio
async def test_headless_run_returns_schema_business_fields() -> None:
    client = FakeClient(
        [
            ChatEnd(
                session_id="session-1",
                status="completed",
                result={"answer": "ok", "err_msg": ""},
                finish_reason=None,
                raw={},
            )
        ]
    )

    result = await HeadlessRunner(client).run(
        "run",
        schema={"type": "object", "properties": {"answer": {"type": "string"}}},
        model="gpt-test",
    )

    assert result == {"answer": "ok"}
    assert client.create_calls == [{"intent": "run", "model": "gpt-test"}]
    assert client.chat_calls == [
        {
            "session_id": "session-1",
            "message": "run",
            "headless": True,
            "output_schema": {"type": "object", "properties": {"answer": {"type": "string"}}},
            "model": "gpt-test",
        }
    ]
    assert client.stop_calls == 0


@pytest.mark.asyncio
async def test_headless_run_returns_text_without_schema() -> None:
    client = FakeClient(
        [
            ChatEnd(
                session_id="session-1",
                status="completed",
                result={"result": "done", "err_msg": ""},
                finish_reason=None,
                raw={},
            )
        ]
    )

    assert await HeadlessRunner(client).run("run") == "done"


@pytest.mark.asyncio
async def test_headless_run_raises_on_err_msg() -> None:
    client = FakeClient(
        [
            ChatEnd(
                session_id="session-1",
                status="completed",
                result={"result": "", "err_msg": "无法完成"},
                finish_reason=None,
                raw={},
            )
        ]
    )

    with pytest.raises(HeadlessError, match="无法完成"):
        await HeadlessRunner(client).run("run")


@pytest.mark.asyncio
async def test_headless_run_raises_on_failed_status() -> None:
    client = FakeClient(
        [
            ChatEnd(
                session_id="session-1",
                status="failed",
                result={"err_msg": "失败原因"},
                finish_reason=None,
                raw={},
            )
        ]
    )

    with pytest.raises(HeadlessError, match="失败原因"):
        await HeadlessRunner(client).run("run")


@pytest.mark.asyncio
async def test_headless_run_raises_on_system_error() -> None:
    client = FakeClient(
        [
            SystemError(
                message="boom",
                session_id="session-1",
                raw={"message": "boom", "session_id": "session-1"},
            )
        ]
    )

    with pytest.raises(HeadlessError, match="boom"):
        await HeadlessRunner(client).run("run")


@pytest.mark.asyncio
async def test_headless_run_waits_for_chat_end_after_system_error() -> None:
    client = FakeClient(
        [
            SystemError(
                message="empty output",
                session_id="session-1",
                raw={"message": "empty output", "session_id": "session-1"},
            ),
            ChatEnd(
                session_id="session-1",
                status="failed",
                result={"err_msg": "LLM 返回空响应"},
                finish_reason="completed",
                raw={},
            ),
        ]
    )

    with pytest.raises(HeadlessError, match="LLM 返回空响应"):
        await HeadlessRunner(client).run("run")

    assert client.stop_calls == 0


@pytest.mark.asyncio
async def test_headless_run_ignores_sessionless_system_error() -> None:
    client = FakeClient(
        [
            SystemError(
                message="unrelated malformed socket request",
                session_id=None,
                raw={"message": "unrelated malformed socket request"},
            ),
            ChatEnd(
                session_id="session-1",
                status="completed",
                result={"result": "done", "err_msg": ""},
                finish_reason="completed",
                raw={},
            ),
        ]
    )

    assert await HeadlessRunner(client).run("run") == "done"
    assert client.stop_calls == 0


@pytest.mark.asyncio
async def test_headless_run_stops_on_timeout() -> None:
    client = FakeClient([], hang=True)

    with pytest.raises(HeadlessError, match="headless run timed out after 0.01s"):
        await HeadlessRunner(client).run("run", timeout_secs=0.01)

    assert client.stop_calls == 1


def test_schema_object_can_use_model_json_schema() -> None:
    class Model:
        @classmethod
        def model_json_schema(cls) -> dict[str, Any]:
            return {"type": "object", "properties": {"answer": {"type": "string"}}}

    assert HeadlessRunner(FakeClient([]))._client is not None
    # Exercise through run's conversion path without needing a live event stream.
    from blade_agent_kit.headless import _schema_to_json_schema

    assert _schema_to_json_schema(Model) == {
        "type": "object",
        "properties": {"answer": {"type": "string"}},
    }
