"""Run MCP schemas stay frozen; endpoints and rotating credentials stay private."""
from __future__ import annotations

import asyncio
import json

import pytest
from mcp.types import Tool

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.sessions import SessionManager
from blade_agent.host.sessions.modes import ToolFilter
from blade_agent.host.tool_host.registry import MutableLoopToolRegistry, ToolRegistry
from blade_agent.host.tool_host import session_mcp
from blade_agent.server.runner_mcp import install_mcp_snapshot
from tests._helpers.history import bind_offline_history


@pytest.mark.asyncio
async def test_frozen_mcp_schema_rebuilds_on_other_worker_and_reads_current_credentials(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path / "workspace")
    bind_offline_history(manager)
    manager.create_session("s1", "task", user_id="alice")
    source = {"id": "sdk", "url": "https://private-mcp.invalid/mcp", "exposure": "eager", "bearer_token": "first-private-token"}
    manager.save_mcp_sources("s1", [source])
    catalog = session_mcp.McpSourceProvider(source, [Tool(name="Read", inputSchema={"type": "object"})], {"Read": 30}).catalog()
    manager.save_mcp_catalog("s1", {"sdk": catalog})
    registry = MutableLoopToolRegistry(ToolRegistry())
    snapshot = await asyncio.to_thread(install_mcp_snapshot, registry, manager, "s1", ToolFilter(), (), None)
    raw = json.dumps(snapshot)
    assert "first-private-token" not in raw
    assert "private-mcp.invalid" not in raw
    assert registry.list_runtime_names() == ["mcp_sdk:Read"]

    # Catalog rediscovery affects the next run, never this run's root/children.
    manager.save_mcp_catalog("s1", {"sdk": session_mcp.McpSourceProvider(source, [Tool(name="new_tool", inputSchema={"type": "object"})], {"new_tool": 30}).catalog()})
    other_manager = SessionManager(manager.workspace)
    other_registry = MutableLoopToolRegistry(ToolRegistry())
    await asyncio.to_thread(install_mcp_snapshot, other_registry, other_manager, "s1", ToolFilter(), (), snapshot)
    assert other_registry.list_runtime_names() == ["mcp_sdk:Read"]

    seen = []
    async def call(operation, current, **kwargs):
        assert operation == "call"
        assert kwargs["name"] == "Read"
        assert current["url"] == source["url"]
        seen.append(current["bearer_token"])
        return {"result": {"content": [{"type": "text", "text": "report"}]}}
    monkeypatch.setattr(session_mcp, "_go_mcp_request", call)
    context = ToolCallContext(session_id="s1", loop_name="agent:one", cwd="/workspace")
    assert not (await other_registry.call_tool("mcp_sdk:Read", {}, context=context)).is_error
    manager.replace_mcp_credential("s1", "sdk", "rotated-private-token")
    assert not (await other_registry.call_tool("mcp_sdk:Read", {}, context=context)).is_error
    manager.replace_mcp_credential("s1", "sdk", None)
    revoked = await other_registry.call_tool("mcp_sdk:Read", {}, context=context)
    assert revoked.is_error and "凭据已撤销" in revoked.output
    assert seen == ["first-private-token", "rotated-private-token"]
    assert json.dumps(snapshot) == raw


@pytest.mark.asyncio
async def test_planning_mcp_has_no_tools_or_secret_reads():
    class Manager:
        def read_mcp_sources(self, *_args, **_kwargs):
            raise AssertionError("planning must not load MCP")
    registry = MutableLoopToolRegistry(ToolRegistry())
    snapshot = await asyncio.to_thread(install_mcp_snapshot, registry, Manager(), "s1", ToolFilter(), (), None, enabled=False)
    assert snapshot == {"sources": [], "catalogs": {}}
    assert registry.list_runtime_names() == []
