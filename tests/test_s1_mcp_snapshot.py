"""Real Go root/child requests keep the credential-free SDK MCP snapshot."""
from __future__ import annotations

import json

import pytest
from mcp.types import Tool

from blade_agent.host.sessions import SessionManager
from blade_agent.host.tool_host import session_mcp
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine,
    run_go_context_turn,
)


def _seed(manager, names):
    source = {
        "id": "sdk", "url": "https://sdk-mcp.invalid/mcp",
        "bearer_token": "fixture-secret-never-forward", "exposure": "eager",
    }
    manager.save_mcp_sources("s1", [source])
    manager.save_mcp_catalog("s1", {"sdk": session_mcp.McpSourceProvider(
        source, [Tool(name=name, inputSchema={"type": "object"}) for name in names],
        {name: 30 for name in names},
    ).catalog()})


@pytest.mark.process
@pytest.mark.asyncio
@pytest.mark.parametrize("change_catalog", [False, True])
async def test_real_go_root_and_child_use_frozen_sdk_mcp_catalog(
    tmp_path, monkeypatch, go_replay_baseline_binary, change_catalog,
):
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("s1", "task", user_id="user-1")
    _seed(manager, ["lookup_report"])
    engine = make_context_engine(tmp_path, manager)

    async def rediscovery_forbidden(*_args, **_kwargs):
        raise AssertionError("a running root/child must use its persisted MCP catalog")

    monkeypatch.setattr(session_mcp.McpSourceProvider, "discover", rediscovery_forbidden)
    result = await run_go_context_turn(
        engine, go_replay_baseline_binary, "s1", "read report", "done", monkeypatch,
        child=True,
        after_run_spec=(lambda: _seed(manager, ["new_catalog_tool"])) if change_catalog else None,
    )
    root = next(record for record in result["records"] if record["kind"] == "run_start")
    snapshot = root["run_spec"]["mcp_tool_snapshot"]
    assert snapshot["sources"] == [{"id": "sdk", "exposure": "eager"}]
    assert [tool["name"] for tool in snapshot["catalogs"]["sdk"]["tools"]] == ["lookup_report"]
    for schemas in (result["tools"], result["child_tools"]):
        names = {tool["function"]["name"] for tool in schemas}
        assert any(name.startswith("mcp_sdk__lookup_report") for name in names), names
        assert not any("new_catalog_tool" in name for name in names), names
    public_output = json.dumps(result)
    assert "fixture-secret-never-forward" not in public_output
    assert "sdk-mcp.invalid" not in public_output
    assert result["records"][-1]["status"] == "completed"
