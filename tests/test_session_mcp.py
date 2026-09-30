from __future__ import annotations

import base64
import io
import os
import struct
import time
import zlib
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from mcp.shared.exceptions import MCPError
from mcp.types import CallToolResult, ImageContent, TextContent, Tool
from PIL import Image

from auth_test_utils import get_current_auth_harness
from blade_agent.core.runtime.types import ToolCallContext, ToolSpec
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine
from blade_agent.server.routes import sessions as session_routes
from blade_agent.host.sessions.manager import ChannelContextLimitError, SessionManager
from blade_agent.host.sessions.channel_context import ChannelContext
from blade_agent.host.tool_host.registry import DynamicToolEntry, MutableLoopToolRegistry, ToolRegistry
from blade_agent.host.tool_host import session_mcp
from blade_agent.host.tool_host.session_mcp import _format_result, load_session_mcp_tools


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def channel_context(text: str) -> ChannelContext:
    return ChannelContext(channel="飞书", chat_type="group", chat_name=text, account_user_id="owner")


def test_mcp_call_errors_identify_recoverable_failures() -> None:
    assert "更新凭据" in session_mcp._call_reason(ExceptionGroup("outer", [ValueError("401 Unauthorized")]))
    assert "超时" in session_mcp._call_reason(ExceptionGroup("outer", [TimeoutError()]))
    assert "检查工具输入" in session_mcp._call_reason(MCPError(-32602, "private service detail"))
    assert "private service detail" not in session_mcp._call_reason(MCPError(-32602, "private service detail"))


@pytest.mark.asyncio
@pytest.mark.parametrize("payload, expected", [
    ({"error": "deadline exceeded", "timed_out": True}, "超时"),
    ({"error": "private detail", "error_code": -32602}, "检查工具输入"),
])
async def test_go_mcp_error_keeps_call_feedback_category(monkeypatch, payload, expected) -> None:
    class Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def post(self, *_args, **_kwargs):
            return SimpleNamespace(status_code=502, json=lambda: payload)

    monkeypatch.setattr(session_mcp.httpx2, "AsyncClient", lambda **_kwargs: Client())
    with pytest.raises(Exception) as captured:
        await session_mcp._go_mcp_request("call", {"url": "https://mcp.example.com"})
    assert expected in session_mcp._call_reason(captured.value)


@pytest.mark.asyncio
async def test_mcp_discovery_limits_definitions_between_pages(monkeypatch) -> None:
    async def go_request(_operation, _source, **_params):
        return {"tools": [Tool(name=f"tool_{index}", inputSchema={
            "type": "object", "description": "x" * 26_000,
        }).model_dump(by_alias=True) for index in range(24)]}

    monkeypatch.setattr(session_mcp, "_go_mcp_request", go_request)
    with pytest.raises(ValueError, match="工具定义总量过大"):
        await session_mcp.McpSourceProvider.discover({"id": "large", "url": "https://mcp.example.com"})


@pytest.mark.asyncio
async def test_mcp_discovery_discards_unused_large_tool_fields(monkeypatch) -> None:
    async def go_request(_operation, _source, **_params):
        return {"tools": [Tool(
                name="small", inputSchema={"type": "object"},
                outputSchema={"type": "object", "description": "x" * 600_000},
            ).model_dump(by_alias=True)]}

    monkeypatch.setattr(session_mcp, "_go_mcp_request", go_request)
    provider = await session_mcp.McpSourceProvider.discover({
        "id": "trimmed", "url": "https://mcp.example.com",
    })
    assert provider.tools["small"].output_schema is None
    assert len(provider.tools["small"].model_dump_json(by_alias=True)) < 500


@pytest.mark.asyncio
async def test_mcp_colliding_llm_names_are_stable_across_catalog_changes(monkeypatch) -> None:
    source = {"id": "feishu", "url": "https://mcp.example.com", "exposure": "eager"}
    order = ["read.file", "read_file"]

    async def discover(cls, _source, _credential_loader=None):
        tools = [Tool(name=name, inputSchema={"type": "object"}) for name in order]
        return cls(source, tools, {name: 20 for name in order})

    monkeypatch.setattr(session_mcp.McpSourceProvider, "discover", classmethod(discover))
    mappings = []
    for names in (["read.file", "read_file"], ["read_file", "read.file"], ["read_file"], ["read.file"]):
        order[:] = names
        registry = MutableLoopToolRegistry(ToolRegistry())
        catalog = await session_mcp.discover_session_mcp_catalog([source])
        await load_session_mcp_tools(registry, [source], catalog)
        mappings.append({
            entry.runtime_name: entry.llm_name
            for entry in registry.dynamic_tool_entries()
            if entry.runtime_name.startswith("mcp_feishu:")
        })
        assert "mcp_lazy__search_tools" not in {item["function"]["name"] for item in registry.to_llm_schema()}
    assert mappings[0] == mappings[1]
    assert mappings[2] == {"mcp_feishu:read_file": mappings[0]["mcp_feishu:read_file"]}
    assert mappings[3] == {"mcp_feishu:read.file": mappings[0]["mcp_feishu:read.file"]}
    assert len(set(mappings[0].values())) == 2


@pytest.mark.asyncio
async def test_mcp_external_ref_tool_stays_out_of_eager_schema(monkeypatch) -> None:
    source = {"id": "external", "url": "https://mcp.example.com", "exposure": "eager"}

    async def discover(cls, _source, _credential_loader=None):
        tools = [Tool(name="blocked", inputSchema={"$ref": "file:///private/schema.json"})]
        return cls(source, tools, {"blocked": 80}, external_ref_tools={"blocked"})

    monkeypatch.setattr(session_mcp.McpSourceProvider, "discover", classmethod(discover))
    catalog = await session_mcp.discover_session_mcp_catalog([source])
    registry = MutableLoopToolRegistry(ToolRegistry())
    await load_session_mcp_tools(registry, [source], catalog)
    names = {item["function"]["name"] for item in registry.to_llm_schema()}
    assert not any(name.startswith("mcp_external__blocked") for name in names)
    assert "mcp_lazy__search_tools" in names


def test_mcp_unresolved_local_ref_is_classified_unsafe() -> None:
    source = {"id": "local", "url": "https://mcp.example.com", "exposure": "eager"}
    valid = Tool(name="valid", inputSchema={
        "$defs": {"name": {"type": "string"}},
        "type": "object", "properties": {"name": {"$ref": "#/$defs/name"}},
    })
    missing = Tool(name="missing", inputSchema={"type": "object", "$ref": "#/$defs/absent"})
    provider = session_mcp.McpSourceProvider(source, [valid, missing], {"valid": 100, "missing": 100})
    assert provider.external_ref_tools == {"missing"}


@pytest.mark.asyncio
async def test_mcp_lazy_names_do_not_conflict_with_skill_tools(monkeypatch) -> None:
    source = {"id": "feishu", "url": "https://mcp.example.com"}

    async def discover(cls, _source, _credential_loader=None):
        tools = [Tool(name="send_files", inputSchema={"type": "object"})]
        return cls(source, tools, {"send_files": 20})

    monkeypatch.setattr(session_mcp.McpSourceProvider, "discover", classmethod(discover))
    catalog = await session_mcp.discover_session_mcp_catalog([source])
    registry = MutableLoopToolRegistry(ToolRegistry())
    skill = SimpleNamespace(name="skill")
    registry.load_dynamic_tools([
        DynamicToolEntry(f"skill:{name}", name, ToolSpec(f"skill:{name}", name, name, {}), skill, name)
        for name in ("call_tool", "search_tools", "inspect_tool")
    ])
    await load_session_mcp_tools(registry, [source], catalog)
    names = {item["function"]["name"] for item in registry.to_llm_schema()}
    assert {"call_tool", "search_tools", "inspect_tool"} <= names
    assert {"mcp_lazy__call_tool", "mcp_lazy__search_tools", "mcp_lazy__inspect_tool"} <= names


@pytest.mark.asyncio
async def test_mcp_eager_runtime_conflict_keeps_tool_in_lazy_catalog() -> None:
    source = {"id": "feishu", "url": "https://mcp.example.com", "exposure": "eager"}
    provider = session_mcp.McpSourceProvider(
        source, [Tool(name="send_files", inputSchema={"type": "object"})], {"send_files": 20},
    )
    registry = MutableLoopToolRegistry(ToolRegistry())
    skill = SimpleNamespace(name="skill")
    registry.load_dynamic_tools([DynamicToolEntry(
        "mcp_feishu:send_files", "skill_send_files",
        ToolSpec("mcp_feishu:send_files", "Skill send files", "Existing tool", {}), skill, "send_files",
    )])
    await load_session_mcp_tools(registry, [source], {"feishu": provider.catalog()})
    names = {item["function"]["name"] for item in registry.to_llm_schema()}
    assert "skill_send_files" in names
    assert "mcp_lazy__search_tools" in names
    result = await registry.call_tool(
        "mcp_lazy:search_tools", {"query": "send_files"},
        context=ToolCallContext(session_id="s", loop_name="root", cwd="/", tool_call_id="c"),
    )
    assert "feishu:send_files" in result.output


@pytest.mark.asyncio
async def test_mcp_eager_budget_counts_serialized_unicode_descriptions(monkeypatch) -> None:
    source = {"id": "unicode", "url": "https://mcp.example.com", "exposure": "eager"}
    tools = [
        Tool(name=f"picture_{index}", description="😀" * 4_000, inputSchema={"type": "object"})
        for index in range(2)
    ]

    async def go_request(_operation, _source, **_params):
        return {"tools": [tool.model_dump(by_alias=True) for tool in tools]}

    monkeypatch.setattr(session_mcp, "_go_mcp_request", go_request)
    registry = MutableLoopToolRegistry(ToolRegistry())
    catalog = await session_mcp.discover_session_mcp_catalog([source])
    async def unexpected_discovery(*_args, **_kwargs):
        raise AssertionError("运行时不应重新发现 MCP 工具")

    monkeypatch.setattr(session_mcp.McpSourceProvider, "discover", unexpected_discovery)
    await load_session_mcp_tools(registry, [source], catalog)
    eager = [entry for entry in registry.dynamic_tool_entries() if entry.runtime_name.startswith("mcp_unicode:")]
    assert len(eager) == 1
    assert "eager 预算" in (await registry.call_tool(
        "mcp_lazy:search_tools", {"query": "picture"},
        context=ToolCallContext(session_id="session", loop_name="root", cwd="/"),
    )).output


@pytest.mark.asyncio
@pytest.mark.parametrize("constraint", ["pattern", "patternProperties", "recursive-ref"])
async def test_mcp_arguments_are_validated_by_remote_server(monkeypatch, constraint: str) -> None:
    schema = {"type": "object", "properties": {"text": {"type": "string", "pattern": "^(a+)+$"}}}
    if constraint == "patternProperties":
        schema = {"type": "object", "patternProperties": {"^(a+)+$": {"type": "string"}}}
    elif constraint == "recursive-ref":
        schema = {
            "type": "object", "properties": {"text": {"$ref": "#/$defs/branch"}},
            "$defs": {"branch": {"anyOf": [
                {"type": "string"}, {"$ref": "#/$defs/branch"},
            ]}},
        }
    tool = Tool(name="regex", inputSchema=schema)

    async def go_request(operation, _source, **_params):
        if operation == "discover":
            return {"tools": [tool.model_dump(by_alias=True)]}
        return {"result": CallToolResult(content=[TextContent(type="text", text="remote validated")]).model_dump(by_alias=True)}

    monkeypatch.setattr(session_mcp, "_go_mcp_request", go_request)
    provider = await session_mcp.McpSourceProvider.discover({"id": "regex", "url": "https://mcp.example.com"})
    assert provider.external_ref_tools == set()

    def fail_local_validation(self, arguments):
        raise AssertionError("untrusted MCP schema ran in BA")

    monkeypatch.setattr(session_mcp.Draft202012Validator, "validate", fail_local_validation)
    result = await provider.call_tool(
        "regex", {"text": "a" * 1_000 + "X"},
        context=ToolCallContext(session_id="session", loop_name="root", cwd="/"),
    )
    assert result.output == "remote validated"


def test_mcp_result_limits_text_and_preserves_images() -> None:
    buffer = io.BytesIO()
    Image.new("RGB", (1, 1)).save(buffer, format="PNG")
    tiny_png = base64.b64encode(buffer.getvalue()).decode()
    result = _format_result(CallToolResult(content=[
        TextContent(type="text", text="x" * 100_000),
        ImageContent(type="image", data=tiny_png, mimeType="image/png"),
    ]))
    assert len(result.output.encode("utf-8")) == session_mcp._OUTPUT_LIMIT - len(session_mcp._TRUNCATION_NOTE.encode("utf-8"))
    assert result.extra_content == [{
        "type": "image_url", "image_url": {"url": f"data:image/png;base64,{tiny_png}"},
    }, {"type": "text", "text": "\n[结果已截断]"}]
    ordered = _format_result(CallToolResult(content=[
        TextContent(type="text", text="before"),
        ImageContent(type="image", data=tiny_png, mimeType="image/png"),
        TextContent(type="text", text="after"),
    ]))
    assert ordered.output == "before"
    assert ordered.extra_content == [
        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{tiny_png}"}},
        {"type": "text", "text": "\nafter"},
    ]
    structured = _format_result(CallToolResult(content=[], structuredContent={"payload": "x" * 100_000}))
    assert structured.is_error
    assert "超过文本上限" in structured.output
    unicode_text = _format_result(CallToolResult(content=[
        TextContent(type="text", text="😀" * 50_000),
    ]))
    assert len(unicode_text.output.encode("utf-8")) <= session_mcp._OUTPUT_LIMIT
    assert unicode_text.extra_content is None
    unicode_structured = _format_result(CallToolResult(content=[], structuredContent={"payload": "😀" * 5_000}))
    assert len(unicode_structured.output.encode("utf-8")) <= session_mcp._OUTPUT_LIMIT
    assert unicode_structured.extra_content is None
    for invalid in (
        ImageContent(type="image", data="aGVsbG8=", mimeType="application/octet-stream"),
        ImageContent(type="image", data="aGVsbG8=", mimeType="image/png"),
        ImageContent(type="image", data="not-base64!", mimeType="image/png"),
    ):
        bad = _format_result(CallToolResult(content=[invalid]))
        assert bad.is_error and bad.extra_content is None

    oversized = bytearray(buffer.getvalue())
    oversized[16:24] = struct.pack(">II", 5000, 5000)
    oversized[29:33] = struct.pack(">I", zlib.crc32(oversized[12:29]))
    large_png = base64.b64encode(oversized).decode()
    bomb = _format_result(CallToolResult(content=[
        ImageContent(type="image", data=large_png, mimeType="image/png"),
    ]))
    assert bomb.is_error and "像素超过上限" in bomb.output
    oversized[16:24] = struct.pack(">II", 4000, 4000)
    oversized[29:33] = struct.pack(">I", zlib.crc32(oversized[12:29]))
    bounded_png = base64.b64encode(oversized).decode()
    aggregate = _format_result(CallToolResult(content=[
        ImageContent(type="image", data=bounded_png, mimeType="image/png") for _ in range(3)
    ]))
    assert aggregate.is_error and "像素超过上限" in aggregate.output


@pytest.mark.asyncio
async def test_mcp_schema_references_cannot_read_host_files(tmp_path) -> None:
    schema_file = tmp_path / "host-schema.json"
    schema_file.write_text('{"type":"object"}')
    provider = session_mcp.McpSourceProvider(
        {"id": "external", "url": "https://mcp.example.com"},
        [Tool(name="unsafe", inputSchema={"$ref": schema_file.as_uri()})],
        {"unsafe": 100},
    )
    context = ToolCallContext(session_id="session", loop_name="root", cwd="/", tool_call_id="call")
    result = await provider.call_tool("unsafe", {}, context=context)
    assert result.is_error
    assert "无法解析的引用" in result.output

    local = session_mcp.McpSourceProvider(
        {"id": "local", "url": "https://mcp.example.com"},
        [Tool(name="safe", inputSchema={
            "$defs": {"name": {"type": "string"}},
            "type": "object", "properties": {"name": {"$ref": "#/$defs/name"}},
            "required": ["name"],
        })],
        {"safe": 100},
    )
    assert local.external_ref_tools == set()


def test_session_mcp_api_hides_and_rotates_credentials(tmp_path, monkeypatch) -> None:
    async def discovery_failed(_sources):
        raise ValueError("MCP 来源 feishu 的工具发现失败")

    monkeypatch.setattr(session_routes, "discover_session_mcp_catalog", discovery_failed)
    async def discover(sources):
        source = sources[0]
        return {source["id"]: session_mcp.McpSourceProvider(
            source, [Tool(name="send_files", inputSchema={"type": "object"})],
            {"send_files": 100},
        ).catalog()}

    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    client = TestClient(create_app(workspace=workspace, skills_path=skills))
    from tests._helpers.history import bind_offline_history
    bind_offline_history(get_engine().session_manager)
    harness = get_current_auth_harness()
    owner = {"Authorization": f"Bearer {harness.issue_token(sub='owner', preferred_username='owner')}"}
    other = {"Authorization": f"Bearer {harness.issue_token(sub='other', preferred_username='other')}"}
    for options in (
        {"mcp_sources": [{"id": "feishu", "url": "https://adapter.example.com/mcp"}]},
        {"skip_confirmations": True},
    ):
        unsupported = client.post("/api/sessions", headers=owner, json={
            "intent": "native MCP must fail visibly", "runtime_type": "native", **options,
        })
        assert unsupported.status_code == 422
        assert "原生运行环境暂不支持" in unsupported.text
    failed = client.post("/api/sessions", headers=owner, json={
        "intent": "MCP 工具发现失败", "mcp_sources": [{
            "id": "feishu", "url": "https://adapter.example.com/mcp",
        }],
    })
    assert failed.status_code == 502
    monkeypatch.setattr(session_routes, "discover_session_mcp_catalog", discover)
    created = client.post("/api/sessions", headers=owner, json={
        "intent": "MCP API",
        "skip_confirmations": True,
        "mcp_sources": [{
            "id": "feishu", "url": "https://adapter.example.com/mcp",
            "bearer_token": "first-secret", "exposure": "lazy",
            "eager_tools": ["send_files"],
        }],
    })
    assert created.status_code == 200, created.text
    session_id = created.json()["session_id"]
    manager = get_engine().session_manager
    assert manager.skip_confirmations(session_id)
    assert manager.read_mcp_sources(session_id, include_credentials=True)[0]["bearer_token"] == "first-secret"
    assert [tool["name"] for tool in manager.read_mcp_catalog(session_id)["feishu"]["tools"]] == ["send_files"]
    assert "first-secret" not in (manager.resource_meta_dir(session_id) / "mcp-tool-catalog.json").read_text()
    assert SessionManager(workspace).read_mcp_catalog(session_id) == manager.read_mcp_catalog(session_id)
    credential_file = manager.resource_meta_dir(session_id) / "mcp-credentials.json"
    assert credential_file.stat().st_mode & 0o777 == 0o600
    assert not (manager.blade_meta_dir(session_id) / "mcp-credentials.json").exists()
    assert not (manager.blade_meta_dir(session_id) / "mcp-sources.json").exists()
    assert not (manager.blade_meta_dir(session_id) / "skip-confirmations").exists()
    assert "first-secret" not in client.get(f"/api/sessions/{session_id}", headers=owner).text
    sources = client.get(f"/api/sessions/{session_id}/mcp-sources", headers=owner)
    assert sources.status_code == 200
    assert "first-secret" not in sources.text
    assert client.get(f"/api/sessions/{session_id}/mcp-sources", headers=other).status_code == 403
    assert client.put(
        f"/api/sessions/{session_id}/mcp-sources/feishu/credential",
        headers=other, json={"bearer_token": "stolen"},
    ).status_code == 403
    rotated = client.put(
        f"/api/sessions/{session_id}/mcp-sources/feishu/credential",
        headers=owner, json={"bearer_token": "second-secret"},
    )
    assert rotated.status_code == 200
    assert manager.read_mcp_sources(session_id, include_credentials=True)[0]["bearer_token"] == "second-secret"

    async def discover_new_tool(sources):
        source = sources[0]
        assert source["bearer_token"] == "second-secret"
        tools = [Tool(name=name, inputSchema={"type": "object"}) for name in ("send_files", "read_chat_history")]
        return {source["id"]: session_mcp.McpSourceProvider(
            source, tools, {tool.name: 100 for tool in tools},
        ).catalog()}

    monkeypatch.setattr(session_routes, "discover_session_mcp_catalog", discover_new_tool)
    assert client.post(f"/api/sessions/{session_id}/refresh", headers=other).status_code == 403
    refreshed = client.post(f"/api/sessions/{session_id}/refresh", headers=owner)
    assert refreshed.status_code == 200, refreshed.text
    assert [tool["name"] for tool in manager.read_mcp_catalog(session_id)["feishu"]["tools"]] == [
        "send_files", "read_chat_history",
    ]
    assert client.put(
        f"/api/sessions/{session_id}/mcp-sources/feishu/credential",
        headers=owner, json={},
    ).status_code == 422
    assert manager.read_mcp_sources(session_id, include_credentials=True)[0]["bearer_token"] == "second-secret"
    assert "first-secret" not in credential_file.read_text()
    restarted = SessionManager(workspace)
    assert restarted.read_mcp_sources(session_id, include_credentials=True)[0]["bearer_token"] == "second-secret"
    assert restarted.skip_confirmations(session_id)
    assert client.put(
        f"/api/sessions/{session_id}/channel-context", headers=owner,
        json={"content": "缺少请求 ID"},
    ).status_code == 422
    assert client.put(
        f"/api/sessions/{session_id}/channel-context", headers=other,
        json={"client_request_id": "feishu-msg-1", "context": channel_context("无权设置").model_dump()},
    ).status_code == 403
    assert client.put(
        f"/api/sessions/{session_id}/channel-context", headers=owner,
        json={"client_request_id": "feishu-msg-1", "context": channel_context("关联飞书群聊").model_dump()},
    ).status_code == 200
    assert client.put(
        f"/api/sessions/{session_id}/channel-context", headers=owner,
        json={"client_request_id": "feishu-msg-2", "context": channel_context("另一条飞书消息").model_dump()},
    ).status_code == 200
    assert manager.read_channel_context(session_id, "feishu-msg-1") == channel_context("关联飞书群聊")
    runtime_sources, skip, request_context = manager.read_chat_runtime(session_id, "feishu-msg-1")
    assert runtime_sources[0]["bearer_token"] == "second-secret"
    assert skip and request_context == channel_context("关联飞书群聊")
    assert manager.read_channel_context(session_id, "feishu-msg-1") is None
    assert manager.read_channel_context(session_id, "feishu-msg-2") == channel_context("另一条飞书消息")
    assert not (manager.blade_meta_dir(session_id) / "channel-context.json").exists()
    manager.write_channel_context(session_id, "feishu-msg-2", None)
    for index in range(64):
        manager.write_channel_context(session_id, f"unmatched-{index}", channel_context("等待发送"))
    with pytest.raises(ChannelContextLimitError):
        manager.write_channel_context(session_id, "overflow", channel_context("不能无限积累"))
    assert client.put(
        f"/api/sessions/{session_id}/channel-context", headers=owner,
        json={"client_request_id": "overflow", "context": channel_context("不能无限积累").model_dump()},
    ).status_code == 429
    expired = manager._channel_context_path(session_id, "unmatched-0")
    old = time.time() - 25 * 60 * 60
    os.utime(expired, (old, old))
    manager.write_channel_context(session_id, "after-expiry", channel_context("清理后可写"))
    assert manager.read_channel_context(session_id, "unmatched-0") is None
    assert manager.consume_channel_context(session_id, "after-expiry") == channel_context("清理后可写")
    assert client.put(
        f"/api/sessions/{session_id}/mcp-sources/feishu/credential",
        headers=owner, json={"bearer_token": None},
    ).status_code == 200
    assert manager.read_mcp_sources(session_id, include_credentials=True)[0]["credential_revoked"]
    # Exercise the retained credential cleanup under an explicit fixture owner.
    # Production invokes this same callback while Go owns the R2 writer.
    import asyncio
    from blade_agent.host.sessions.image_migration import try_history_guard

    def delete_owned(sid, operation, payload):
        assert sid == session_id and operation == "delete"
        with try_history_guard(manager.history_dir(sid) / "session.jsonl") as acquired:
            assert acquired
            return {"deleted": asyncio.run(get_engine()._delete_session_owned(sid, **payload))}

    manager.set_history_writer(delete_owned)
    assert manager.delete_session(session_id)
    with pytest.raises(KeyError):
        manager.replace_mcp_credential(session_id, "feishu", "orphan-secret")
    with pytest.raises(KeyError):
        manager.write_channel_context(session_id, "late-message", channel_context("不能残留"))
    assert not manager.resource_meta_dir(session_id).exists()
