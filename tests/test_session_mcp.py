from __future__ import annotations

import os
import time

from blade_agent.host.sessions.manager import SessionManager

import pytest
from fastapi.testclient import TestClient
from mcp.types import Tool

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine
from blade_agent.server.routes import sessions as session_routes
from blade_agent.host.sessions.manager import ChannelContextLimitError
from blade_agent.host.sessions.channel_context import ChannelContext

pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def channel_context(text: str) -> ChannelContext:
    return ChannelContext(channel="飞书", chat_type="group", chat_name=text, account_user_id="owner")



def test_session_mcp_api_hides_and_rotates_credentials(tmp_path, monkeypatch) -> None:
    async def discovery_failed(_sources, *, user_id=""):
        raise ValueError("MCP 来源 feishu 的工具发现失败")

    monkeypatch.setattr(session_routes, "discover_session_mcp_catalog", discovery_failed)
    async def discover(sources, *, user_id=""):
        assert user_id == "owner"
        source = sources[0]
        return {source["id"]: {"tools": [{"name": "send_files", "inputSchema": {"type": "object"}}]}}

    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    client = TestClient(create_app(workspace=workspace))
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
    with monkeypatch.context() as rpc_scope:
        rpc_scope.setattr(session_routes, "_resolve_create_runtime", lambda *args: ("daemon", None, None))
        unsupported_rpc = client.post("/api/sessions", headers=owner, json={
            "intent": "RPC remains sandbox-only", "runtime_type": "daemon",
            "mcp_sources": [{"id": "app", "url": "BLADE-RPC://provider", "bearer_token": "source-secret-123456"}],
        })
        assert unsupported_rpc.status_code == 422
        assert "应用 RPC 工具暂仅支持沙盒会话" in unsupported_rpc.text
    lazy_created = client.post("/api/sessions", headers=owner, json={
        "intent": "lazy MCP without connecting", "mcp_sources": [{
            "id": "offline", "url": "https://offline.example/mcp", "description": "离线客户系统",
        }],
    })
    assert lazy_created.status_code == 200, lazy_created.text
    lazy_id = lazy_created.json()["session_id"]
    assert client.post(f"/api/sessions/{lazy_id}/refresh", headers=owner).status_code == 200
    assert get_engine().session_manager.read_mcp_catalog(lazy_id) == {}
    assert get_engine().session_manager.read_mcp_sources(lazy_id)[0]["description"] == "离线客户系统"
    failed = client.post("/api/sessions", headers=owner, json={
        "intent": "MCP 工具发现失败", "mcp_sources": [{
            "id": "feishu", "url": "https://adapter.example.com/mcp", "exposure": "eager",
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

    async def discover_new_tool(sources, *, user_id=""):
        source = sources[0]
        assert source["bearer_token"] == "second-secret"
        tools = [Tool(name=name, inputSchema={"type": "object"}) for name in ("send_files", "read_chat_history")]
        return {source["id"]: {"tools": [tool.model_dump(by_alias=True) for tool in tools]}}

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
