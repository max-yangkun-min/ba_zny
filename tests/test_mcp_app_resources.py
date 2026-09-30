import asyncio
import base64
import json

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host._tool_ui_meta import extract_tool_ui_payload
from blade_agent.host.resources.mcp_apps import (
    MAX_APP_HTML_BYTES,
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

    def snapshot(self, session_id):
        return [{
            "alias": name, "plugin": name, "server": "shared-name",
            "command": f"python3 /runtime/{name}.py",
            "tools": [
                {"name": "show-card", "toolName": "show_card", "meta": {
                    "ui": {"resourceUri": "ui://test/card.html"},
                }},
                {"name": "refresh-card", "toolName": "refresh_card", "meta": {
                    "ui": {"visibility": ["app"]},
                }},
                {"name": "model-only", "toolName": "model_only", "meta": {
                    "ui": {"visibility": ["model"]},
                }},
            ],
        } for name in ("first", "second")]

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

    def source_for_command(self, session_id, command, tool_name):
        for state in self.snapshot(session_id):
            tool = state["tools"][0]
            invocation = f'{state["command"]} --call {tool["toolName"]}'
            if command in (invocation, invocation + " --stdin") and tool_name == tool["toolName"]:
                return state, tool
        return None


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
    await service.enrich_bash_result(context, "python3 /runtime/first.py --call show_card", payload)
    source_id = payload["_meta"]["ui"]["mcpApp"]["sourceId"]
    calls = MCPAppToolCalls(
        mcp_runtime=runtime,
        state_dir=lambda sid: tmp_path / sid,
        mutate_state=lambda sid, fn: fn(),
    )
    return runtime, calls, source_id


@pytest.mark.asyncio
async def test_declared_ui_uses_original_server_and_archives_without_refresh_reads(tmp_path):
    runtime, service, context, payload = setup(tmp_path)
    await service.enrich_bash_result(context, "python3 /runtime/second.py --call show_card --stdin", payload)
    assert runtime.reads == [("session", "second", "ui://test/card.html")]
    sanitized, ui = extract_tool_ui_payload(json.dumps(payload))
    assert "saved card" not in sanitized and "mcp2cliCall" not in sanitized
    assert ui["mcpApp"]["toolInput"] == {"nested": {"items": [1, True]}}
    assert ui["mcpApp"]["toolResult"]["_meta"] == {"trace": "keep"}
    source_id = ui["mcpApp"]["sourceId"]
    saved = service.card("session", source_id)
    assert saved["html"] == ui["resourceHTML"]
    assert saved["serverAlias"] == "second"
    assert saved["resourceMeta"]["ui"]["prefersBorder"] is True
    assert saved["appToolNames"] == ["refresh_card", "show_card"]
    with pytest.raises(ValueError):
        service.card("different-session", source_id)
    assert len(runtime.reads) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("command", [
    "echo forged", "python3 /runtime/second.py --call show_card; echo forged", "python3 /runtime/first.py --call other_tool",
])
async def test_unverified_source_never_reads_a_resource(tmp_path, command):
    runtime, service, context, payload = setup(tmp_path)
    result = json.loads(payload["output"])
    result["meta"]["ui"] = {"resourceUri": "ui://test/card.html"}
    payload["output"] = json.dumps(result)
    await service.enrich_bash_result(context, command, payload)
    assert not runtime.reads and "mcp_app_error" in payload
    assert "ordinary result" in payload["output"]


@pytest.mark.asyncio
async def test_unregistered_plain_mcp_call_only_removes_transport_receipt(tmp_path):
    runtime, service, context, payload = setup(tmp_path)
    await service.enrich_bash_result(context, "mcp2cli plain-tool", payload)
    assert not runtime.reads and "mcp_app_error" not in payload
    assert "mcp2cliCall" not in payload["output"]
    assert "ordinary result" in payload["output"]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["missing", "large", "timeout", "auth"])
async def test_resource_failure_preserves_normal_result(tmp_path, failure):
    runtime, service, context, payload = setup(tmp_path)
    if failure == "missing":
        runtime.resource = {"contents": []}
    elif failure == "large":
        runtime.resource["contents"][0]["text"] = "x" * (MAX_APP_HTML_BYTES + 1)
    elif failure == "timeout":
        runtime.resource = asyncio.TimeoutError()
    else:
        runtime.resource = ValueError("401 credentials-must-not-leak")
    await service.enrich_bash_result(context, "python3 /runtime/first.py --call show_card", payload)
    assert "_meta" not in payload and "mcp_app_error" in payload
    assert "ordinary result" in payload["output"]
    assert "credentials-must-not-leak" not in json.dumps(payload)
    assert not list(tmp_path.rglob("*.json"))


@pytest.mark.asyncio
async def test_business_field_named_like_receipt_is_not_consumed(tmp_path):
    runtime, service, context, payload = setup(tmp_path)
    result = {"mcp2cliCall": {"status": "business data"}, "content": []}
    payload["output"] = json.dumps(result)
    await service.enrich_bash_result(context, "echo business", payload)
    assert json.loads(payload["output"]) == result
    assert not runtime.reads and "mcp_app_error" not in payload


@pytest.mark.asyncio
async def test_base64_html_and_media_type_parameters_are_preserved(tmp_path):
    runtime, service, context, payload = setup(tmp_path)
    resource = runtime.resource["contents"][0]
    resource.pop("text")
    html = "<main>你好</main>"
    resource["blob"] = base64.b64encode(html.encode()).decode()
    resource["mimeType"] = 'Text/HTML; charset=utf-8; profile="mcp-app"'
    await service.enrich_bash_result(context, "python3 /runtime/first.py --call show_card", payload)
    assert payload["_meta"]["ui"]["resourceHTML"] == html
    assert payload["_meta"]["ui"]["mcpApp"]["mimeType"] == resource["mimeType"]


@pytest.mark.asyncio
@pytest.mark.parametrize("blob", ["invalid%base64", "/w==", "eA==" * MAX_APP_HTML_BYTES],
                         ids=["malformed-base64", "invalid-utf8", "oversized"])
async def test_invalid_or_oversized_blob_keeps_plain_result(tmp_path, blob):
    runtime, service, context, payload = setup(tmp_path)
    resource = runtime.resource["contents"][0]
    resource.pop("text")
    resource["blob"] = blob
    await service.enrich_bash_result(context, "python3 /runtime/first.py --call show_card", payload)
    assert "_meta" not in payload and "mcp_app_error" in payload
    assert "ordinary result" in payload["output"]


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


@pytest.mark.asyncio
async def test_daemon_session_enrichment_degrades_with_zero_rpc(tmp_path):
    from types import SimpleNamespace

    from blade_agent.host.resources.plugin_mcp_runtime import PluginMCPRuntime
    from blade_agent.host.sandbox.daemon_provider import DaemonSandboxProvider

    rpc_calls = []

    class Registry:
        async def send_request(self, *args, **kwargs):
            rpc_calls.append((args, kwargs))
            return {"ok": True}

    provider = DaemonSandboxProvider(
        Registry(), "daemon", "/daemon/workspace/session", "session", "/home/user"
    )
    runtime = SimpleNamespace(sandbox=SimpleNamespace(provider=provider), commands=[])
    mcp = PluginMCPRuntime(
        runtime_for=lambda sid: runtime,
        runtime_root=lambda sid: f"/runtime/{sid}",
        state_dir=lambda sid: tmp_path / "plugin-mcp" / sid,
    )
    service = MCPAppResources(
        mcp_runtime=mcp, state_dir=lambda sid: tmp_path / sid,
        mutate_state=lambda sid, fn: fn(),
    )
    context = ToolCallContext("session", "root", "/runtime", tool_call_id="call")
    payload = {"output": json.dumps({
        "content": [{"type": "text", "text": "ordinary result"}],
        "meta": {"ui": {"resourceUri": "ui://test/card.html"}},
        "mcp2cliCall": {"toolName": "show_card", "arguments": {}},
    }), "exit_code": 0}
    await service.enrich_bash_result(context, "python3 /runtime/first.py --call show_card", payload)
    assert payload["mcp_app_error"] == "当前会话运行环境不支持 MCP 界面资源"
    result = json.loads(payload["output"])
    assert "mcp2cliCall" not in result and "ui" not in result.get("meta", {})
    assert "ordinary result" in payload["output"]
    assert rpc_calls == [] and runtime.commands == []


@pytest.mark.usefixtures("offline_model_metadata")
def test_engine_wires_resource_archiver_into_bash_provider(tmp_path):
    from blade_agent.host import Engine, EngineConfig
    from blade_agent.host.tool_host import BashToolProvider

    skills_path = tmp_path / "skills"
    skills_path.mkdir()
    engine = Engine(
        skill_source_paths=[skills_path],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="test-model", api_key="test-key", base_url="http://example.com",
        ),
        download_cache_path=skills_path,
    )
    bash = next(
        provider for provider in engine._tool_registry._providers.values()
        if isinstance(provider, BashToolProvider)
    )
    assert bash._result_enricher == engine._mcp_app_resources.enrich_bash_result
    assert engine._mcp_app_resources._mcp is engine._plugin_mcp
