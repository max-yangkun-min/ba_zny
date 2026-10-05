import asyncio
import json

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.resources.mcp_apps import (
    MCPAppCallbackError,
    MCPAppResources,
    MCPAppToolCalls,
    _wire_tool_result,
)


def test_app_wire_result_omits_absent_protocol_fields_but_keeps_business_nulls():
    result = _wire_tool_result({
        "content": [{"type": "text", "text": "sample", "annotations": None, "meta": None}],
        "structuredContent": {"rows": [[None]], "optional": None}, "meta": None,
    })
    assert result["content"] == [{"type": "text", "text": "sample"}]
    assert result["structuredContent"] == {"rows": [[None]], "optional": None}
    assert "_meta" not in result


class Runtime:
    def __init__(self):
        self.reads = []
        self.calls = []
        self.call_response = {"content": [{"type": "text", "text": "card action"}]}
        self.call_started = None
        self.call_release = None
        self.resource = {"contents": [{
            "uri": "ui://test/card.html", "text": "<main>saved card</main>",
            "mimeType": "text/html;profile=mcp-app",
            "_meta": {"ui": {"csp": {"connectDomains": []}, "prefersBorder": True}},
        }]}

    async def check(self, session_id, source):
        pass

    async def read_resource(self, session_id, alias, uri):
        self.reads.append((session_id, alias, uri))
        if isinstance(self.resource, BaseException):
            raise self.resource
        return self.resource

    async def call_tool(self, session_id, alias, tool_name, arguments):
        self.calls.append((session_id, alias, tool_name, arguments))
        if self.call_started is not None and self.call_release is not None:
            self.call_started.set()
            await self.call_release.wait()
        if isinstance(self.call_response, BaseException):
            raise self.call_response
        return self.call_response



def setup(tmp_path):
    runtime = Runtime()
    service = MCPAppResources(mcp_runtime=runtime, state_dir=lambda sid: tmp_path / sid,
                              mutate_state=lambda sid, fn: fn())
    context = ToolCallContext("session", "root", "/runtime", tool_call_id="call")
    payload = {"output": json.dumps({
        "content": [{"type": "text", "text": "ordinary result"}],
        "meta": {"trace": "keep"},
        "mcp2cliCall": {"toolName": "show_card", "arguments": {"nested": {"items": [1, True]}}},
    }), "exit_code": 0}
    return runtime, service, context, payload


async def archive_card(tmp_path):
    runtime, service, context, payload = setup(tmp_path)
    source_id = "a" * 32
    service._save("session", {
        "sourceId": source_id, "html": "<main>saved card</main>",
        "resourceUri": "ui://test/card.html", "mimeType": "text/html;profile=mcp-app",
        "resourceMeta": {}, "toolInput": {"nested": {"items": [1, True]}},
        "toolResult": {"content": [{"type": "text", "text": "ordinary result"}]},
        "serverAlias": "first", "plugin": "first", "toolName": "show_card",
        "appToolNames": ["show_card", "refresh_card"],
    })
    calls = MCPAppToolCalls(
        mcp_runtime=runtime,
        state_dir=lambda sid: tmp_path / sid,
        mutate_state=lambda sid, fn: fn(),
    )
    return runtime, calls, source_id


@pytest.mark.asyncio
async def test_archived_card_call_uses_saved_source_and_replays_completed_response(tmp_path):
    runtime, calls, source_id = await archive_card(tmp_path)
    first = await calls.call_tool(
        "session", source_id=source_id, request_id="frame-1:7",
        tool_name="show_card", arguments={"choice": "one"},
    )
    replay = await calls.call_tool(
        "session", source_id=source_id, request_id="frame-1:7",
        tool_name="show_card", arguments={"choice": "one"},
    )
    assert runtime.calls == [("session", "first", "show_card", {"choice": "one"})]
    assert first.response == replay.response == runtime.call_response
    assert replay.replayed is True
    saved = next((tmp_path / "session" / "requests").glob("*.json"))
    assert json.loads(saved.read_text())["state"] == "completed"
    restored = calls.restore("session", source_id)
    assert restored["toolResult"] == first.response
    assert restored["toolInput"] == {"choice": "one"}
    assert len(runtime.calls) == 1
    original = json.loads((tmp_path / "session" / f"{source_id}.json").read_text())
    assert original["toolInput"] == {"nested": {"items": [1, True]}}

    runtime.call_response = {"content": [{"type": "text", "text": "unavailable"}], "isError": True}
    await calls.call_tool(
        "session", source_id=source_id, request_id="frame-1:8",
        tool_name="show_card", arguments={"choice": "two"},
    )
    restored = calls.restore("session", source_id)
    assert restored["toolResult"]["isError"] is True
    assert restored["previousToolResult"] == first.response
    assert restored["previousToolInput"] == {"choice": "one"}
    assert len(runtime.calls) == 2


@pytest.mark.asyncio
async def test_card_callback_only_allows_archived_server_app_tools(tmp_path):
    runtime, calls, source_id = await archive_card(tmp_path)
    allowed = await calls.call_tool(
        "session", source_id=source_id, request_id="frame-2:0",
        tool_name="refresh_card", arguments={},
    )
    assert allowed.response == runtime.call_response
    assert runtime.calls == [("session", "first", "refresh_card", {})]
    with pytest.raises(MCPAppCallbackError, match="无权调用"):
        await calls.call_tool(
            "session", source_id=source_id, request_id="frame-2:1",
            tool_name="model_only", arguments={},
        )
    with pytest.raises(MCPAppCallbackError, match="不属于当前会话"):
        await calls.call_tool(
            "other-session", source_id=source_id, request_id="frame-2:2",
            tool_name="show_card", arguments={},
        )
    assert len(runtime.calls) == 1


@pytest.mark.asyncio
async def test_unknown_callback_outcome_is_archived_and_never_replayed(tmp_path):
    runtime, calls, source_id = await archive_card(tmp_path)
    runtime.call_response = TimeoutError()
    first = await calls.call_tool(
        "session", source_id=source_id, request_id="frame-3:4",
        tool_name="show_card", arguments={"choice": "one"},
    )
    second = await calls.call_tool(
        "session", source_id=source_id, request_id="frame-3:4",
        tool_name="show_card", arguments={"choice": "one"},
    )
    assert len(runtime.calls) == 1
    assert first.response["isError"] is True
    assert second.replayed is True
    assert "不会自动重放" in second.response["content"][0]["text"]


@pytest.mark.asyncio
async def test_concurrent_callback_delivery_claims_one_side_effect(tmp_path):
    runtime, calls, source_id = await archive_card(tmp_path)
    runtime.call_started = asyncio.Event()
    runtime.call_release = asyncio.Event()
    first_task = asyncio.create_task(calls.call_tool(
        "session", source_id=source_id, request_id="frame-4:9",
        tool_name="show_card", arguments={"choice": "one"},
    ))
    await asyncio.wait_for(runtime.call_started.wait(), timeout=1)
    duplicate = await calls.call_tool(
        "session", source_id=source_id, request_id="frame-4:9",
        tool_name="show_card", arguments={"choice": "one"},
    )
    runtime.call_release.set()
    await first_task
    assert len(runtime.calls) == 1
    assert duplicate.replayed is True
    assert "正在处理" in duplicate.response["content"][0]["text"]
