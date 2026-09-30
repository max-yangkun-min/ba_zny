"""Dedicated topic references stay structured in both Python SDK entry points."""

from types import SimpleNamespace

import pytest

from blade_agent_kit.client import BladeAgentClient
from blade_agent_kit.types import RunOptions


REFS = [{"topic_id": "topic", "path": "report.txt"}]


def test_chat_passes_refs_without_changing_user_message():
    client = object.__new__(BladeAgentClient)
    calls = []
    client._socket = SimpleNamespace(
        chat=lambda session, payload: calls.append(payload)
    )
    client.chat("s1", "hello", topic_asset_refs=REFS)
    client.chat("s1", "next")
    assert calls[0] == {
        "session_id": "s1",
        "message": "hello",
        "topic_asset_refs": REFS,
    }
    assert "topic_asset_refs" not in calls[1]


@pytest.mark.asyncio
async def test_run_options_pass_refs():
    client = object.__new__(BladeAgentClient)
    calls = []

    async def collect(session, payload):
        calls.append(payload)
        return "done"

    client._collect_run_result = collect
    result = await client.run("s1", "hello", RunOptions(topic_asset_refs=REFS))
    assert result == "done"
    assert calls[0]["topic_asset_refs"] == REFS
    assert calls[0]["message"] == "hello"
