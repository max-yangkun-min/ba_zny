"""配置闸门：缺配置不建 MCP、不广播 Skill；保存与首次准备彼此独立。"""

from __future__ import annotations

import asyncio
import io
import json
import zipfile
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.resources.hub import InstalledItem
from blade_agent.host.resources.plugin_config import PluginConfigState
from blade_agent.host.resources.runtime import ResourceRuntime
from blade_agent.host.sessions.index import SessionIndex

DIALECT = "https://json-schema.org/draft/2020-12/schema"

LOGIN_SCHEMA = {
    "$schema": DIALECT,
    "type": "object",
    "required": ["token"],
    "properties": {"token": {"type": "string", "writeOnly": True, "minLength": 1}},
}


def package(name: str = "demo", *, schema: dict | None = None, skill: bool = True, mcp: bool = True) -> bytes:
    contents: dict[str, str] = {
        "plugin.json": json.dumps({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            "name": name,
            "extensions": {"cn.com.bladeai.agent": {"config": {"schema": "./cn.com.bladeai.agent/config.schema.json", "fields": {"token": {"scope": "personal", "secret": True}}}}} if schema is not None else {},
        })
    }
    if schema is not None:
        contents["cn.com.bladeai.agent/config.schema.json"] = json.dumps(schema)
    if skill:
        contents["skills/greet/SKILL.md"] = "---\nname: greet\ndescription: greet\n---\nHello"
    if mcp:
        contents["mcp.json"] = json.dumps({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
            "mcpServers": {name: {"type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/server.py"]}},
        })
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        for relative, text in contents.items():
            archive.writestr(relative, text)
    return buf.getvalue()


class Hub:
    def __init__(self, payload: bytes) -> None:
        self._payload = payload

    async def installed(self) -> list[InstalledItem]:
        return [InstalledItem("plugins", "demo", "d1", {})]

    async def download(self, kind: str, name: str) -> bytes:
        return self._payload


class Channel:
    """Counts every access so a test can prove what the platform did *not* do."""

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.reads = 0
        self.writes = 0

    async def read_bytes(self, path: str) -> bytes | None:
        self.reads += 1
        return self.files.get(path)

    async def write_atomic(self, path: str, content: bytes) -> None:
        self.writes += 1
        self.files[path] = content


def runtime_for(
    tmp_path: Path,
    index: SessionIndex,
    hub: Hub,
    channel: Channel,
    *,
    prepare_mcp=None,
    channel_calls: list[str] | None = None,
) -> ResourceRuntime:
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / "runtime" / sid,
        runtime_state_display_path=lambda sid: tmp_path / "runtime" / sid,
        resource_meta_dir=lambda sid: tmp_path / "meta" / sid,
        resource_cache_dir=lambda sid: tmp_path / "cache",
        execution_runtime=None,
        token_for=lambda sid: asyncio.sleep(0, result="token"),
        env_for=lambda sid: {},
        spawn_fork=lambda request: asyncio.sleep(0, result=ToolResult(output="")),
        plugin_selection=index.get_plugin_selection,
        select_plugin=index.set_plugin_selected,
        plugin_mutation=index.run_plugin_mutation,
        prepare_mcp=prepare_mcp,
    )
    runtime.sync._client_factory = lambda token: hub
    class Config:
        state = "required" if b"config.schema.json" in hub._payload else "not_required"
        def declare(self, *_):
            return "unchecked" if self.state != "not_required" else "not_required"
        async def read(self, *_):
            return PluginConfigState(self.state, None, None, {}, [], None, [])
        async def state_for_activation(self, *_):
            return self.state
    runtime.config = Config()
    return runtime


@pytest.fixture
def index(tmp_path):
    result = SessionIndex(tmp_path / "db")
    for name in ("s1", "s2"):
        result.create(name, "test", user_id="ba-user")
    return result


@pytest.mark.asyncio
async def test_missing_config_keeps_selection_but_skips_mcp(tmp_path, index):
    prepared: list[str] = []

    async def prepare_mcp(session_id, name, package):
        prepared.append(name)

    channel = Channel()
    runtime = runtime_for(
        tmp_path, index, Hub(package(schema=LOGIN_SCHEMA)), channel, prepare_mcp=prepare_mcp
    )

    result = await runtime.set_plugin_active("s1", "demo", True)

    assert result["active"] is True
    assert result["status"] == "required"
    assert prepared == []
    assert index.get_plugin_selection("s1") == {"demo"}
    assert channel.writes == 0
    # 包与 Skill 投影已经就绪，但能力清单不能说它可用
    assert runtime.plugin_skill_names("s1") == {"demo"}
    assert runtime.pending_plugin_config("s1") == {"demo"}
    listed = {item["name"]: item for item in await runtime.list_plugins("s1")}
    assert listed["demo"]["config"] == "unchecked"
    assert listed["demo"]["status"] == "required"


@pytest.mark.asyncio
async def test_saving_config_does_not_touch_mcp_and_the_next_activation_finishes_preparation(
    tmp_path, index
):
    prepared: list[str] = []

    async def prepare_mcp(session_id, name, package):
        prepared.append(name)

    channel = Channel()
    runtime = runtime_for(
        tmp_path, index, Hub(package(schema=LOGIN_SCHEMA)), channel, prepare_mcp=prepare_mcp
    )
    await runtime.set_plugin_active("s1", "demo", True)
    assert prepared == []

    runtime.config.state = "configured"
    # 保存配置本身不重启 MCP、不清缓存
    assert prepared == []
    assert (await runtime.config.read("s1", "demo")).values == {}

    finished = await runtime.set_plugin_active("s1", "demo", True)
    assert finished["status"] == "valid"
    assert prepared == ["demo"]
    assert runtime.plugin_skill_names("s1") == {"demo"}


@pytest.mark.asyncio
async def test_pure_skill_plugin_config_gate_uses_the_same_readiness(tmp_path, index):
    channel = Channel()
    runtime = runtime_for(
        tmp_path, index, Hub(package(schema=LOGIN_SCHEMA, mcp=False)), channel, prepare_mcp=None
    )

    blocked = await runtime.set_plugin_active("s1", "demo", True)
    assert blocked["status"] == "required"
    # 只拦 MCP 是不够的：纯 Skill 插件同样不能在缺配置时被当作可用能力
    assert runtime.plugin_skill_names("s1") == {"demo"}
    assert runtime.pending_plugin_config("s1") == {"demo"}

    runtime.config.state = "configured"
    ready = await runtime.set_plugin_active("s1", "demo", True)
    assert ready["status"] == "valid"
    assert runtime.plugin_skill_names("s1") == {"demo"}


@pytest.mark.asyncio
async def test_declaration_free_plugin_keeps_its_old_behaviour(tmp_path, index):
    prepared: list[str] = []

    async def prepare_mcp(session_id, name, package):
        prepared.append(name)

    channel = Channel()
    runtime = runtime_for(tmp_path, index, Hub(package()), channel, prepare_mcp=prepare_mcp)
    result = await runtime.set_plugin_active("s1", "demo", True)

    assert result["status"] == "valid" and prepared == ["demo"]
    listed = {item["name"]: item for item in await runtime.list_plugins("s1")}
    assert listed["demo"]["config"] == "not_required"
