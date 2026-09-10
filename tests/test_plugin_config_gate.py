"""配置闸门：缺配置不建 MCP、不广播 Skill；保存与首次准备彼此独立。"""

from __future__ import annotations

import asyncio
import io
import json
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.engine import Engine
from blade_agent.host.resources.hub import InstalledItem
from blade_agent.host.resources.plugin_config import PluginConfigUnavailable, user_config_path
from blade_agent.host.resources.runtime import ResourceRuntime
from blade_agent.host.sessions.index import SessionIndex

DIALECT = "https://json-schema.org/draft/2020-12/schema"

LOGIN_SCHEMA = {
    "$schema": DIALECT,
    "type": "object",
    "required": ["token"],
    "properties": {"token": {"type": "string", "writeOnly": True, "minLength": 1}},
}


@pytest.mark.parametrize("runtime_type", ["daemon", "native"])
def test_daemon_backed_runtime_never_receives_sandbox_config_path(runtime_type):
    engine = SimpleNamespace(_session_runtime_index=SimpleNamespace(
        get=lambda _: SimpleNamespace(runtime_type=runtime_type),
    ))
    assert Engine._plugin_config_channel(engine, "session") is None


def package(name: str = "demo", *, schema: dict | None = None, skill: bool = True, mcp: bool = True) -> bytes:
    contents: dict[str, str] = {
        "plugin.json": json.dumps({
            "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            "name": name,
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
        plugin_config_channel=lambda sid: (
            channel_calls.append(sid) if channel_calls is not None else None
        )
        or channel,
        plugin_config_lock_root=lambda sid: tmp_path / "locks",
    )
    runtime.sync._client_factory = lambda token: hub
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
    assert channel.writes == 0 and channel.reads == 1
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

    saved = await runtime.config.update(
        "s1", "demo", expected_revision=None, set_values=[{"path": "/token", "value": "t-1"}], remove=[]
    )
    assert saved.state == "configured" and channel.writes == 1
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

    await runtime.config.update(
        "s1", "demo", expected_revision=None, set_values=[{"path": "/token", "value": "t-1"}], remove=[]
    )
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


@pytest.mark.asyncio
async def test_a_broken_declaration_does_not_start_mcp(tmp_path, index):
    prepared: list[str] = []

    async def prepare_mcp(session_id, name, package):
        prepared.append(name)

    channel = Channel()
    broken = {"$schema": DIALECT, "type": "array", "items": {"writeOnly": True}}
    runtime = runtime_for(
        tmp_path, index, Hub(package(schema=broken)), channel, prepare_mcp=prepare_mcp
    )
    result = await runtime.set_plugin_active("s1", "demo", True)

    assert result["status"] == "required" and prepared == []
    listed = {item["name"]: item for item in await runtime.list_plugins("s1")}
    assert listed["demo"]["config"] == "error"


@pytest.mark.asyncio
async def test_default_config_reaches_the_file_the_plugin_reads(tmp_path, index):
    channel = Channel()
    runtime = runtime_for(
        tmp_path, index, Hub(package(schema=LOGIN_SCHEMA)), channel, prepare_mcp=None
    )
    await runtime.set_plugin_active("s1", "demo", True)
    await runtime.config.update(
        "s1", "demo", expected_revision=None, set_values=[{"path": "/token", "value": "t-1"}], remove=[]
    )

    assert json.loads(channel.files[user_config_path("demo")]) == {"token": "t-1"}
    # 配置属于用户而不是会话：另一个会话准备同一个插件后读到的是同一份文件
    await runtime.set_plugin_active("s2", "demo", True)
    assert (await runtime.config.read("s2", "demo")).state == "configured"
    assert channel.writes == 1
    # 没有准备该插件的会话读不到配置：它连声明都没有，也就没有可校验的 schema
    with pytest.raises(PluginConfigUnavailable):
        await runtime.config.read("s3", "demo")


@pytest.mark.asyncio
async def test_listing_and_chat_never_open_the_keychain(tmp_path, index):
    channel = Channel()
    calls: list[str] = []
    runtime = runtime_for(
        tmp_path, index, Hub(package(schema=LOGIN_SCHEMA)), channel, channel_calls=calls
    )
    await runtime.set_plugin_active("s1", "demo", True)
    calls.clear()
    channel.reads = 0
    assert channel.writes == 0

    for _ in range(50):
        await runtime.list_plugins("s1")
    assert calls == []
    assert channel.reads == 0

    # 一个用户保存一次只写一次：同用户 50 个会话不会 fan-out 成 50 次写。
    for session in range(1, 51):
        index.create(f"extra-{session}", "test", user_id="ba-user")
    await runtime.config.update(
        "s1", "demo", expected_revision=None, set_values=[{"path": "/token", "value": "t-2"}], remove=[]
    )
    assert channel.writes == 1
    for session in range(1, 51):
        await runtime.list_plugins(f"extra-{session}")
    assert channel.writes == 1 and channel.reads == 1


@pytest.mark.asyncio
async def test_builtin_demo_plugin_is_visible_and_asks_for_configuration(tmp_path, index):
    channel = Channel()
    runtime = runtime_for(tmp_path, index, Hub(package()), channel)

    before = {item["name"]: item for item in await runtime.list_plugins("s1")}
    # 未准备的插件不下载整包，因此只有技术 ID 与通用图标
    assert before["demo-login"]["display_name"] is None and before["demo-login"]["icon"] is None
    assert before["demo-login"]["config"] == "unchecked"

    gated = await runtime.set_plugin_active("s1", "demo-login", True)
    assert gated["status"] == "required"

    listed = {item["name"]: item for item in await runtime.list_plugins("s1")}
    assert listed["demo-login"]["display_name"] == "示例登录"
    assert listed["demo-login"]["icon"]

    state = await runtime.config.read("s1", "demo-login")
    assert state.state == "required"
    assert state.schema is not None
    assert any(item["path"] == "/mode" for item in state.errors)

    saved = await runtime.config.update(
        "s1",
        "demo-login",
        expected_revision=None,
        set_values=[
            {"path": "/mode", "value": "token"},
            {"path": "/account/token", "value": "d-123"},
            {"path": "/scopes", "value": ["read"]},
        ],
        remove=[],
    )
    assert saved.state == "configured"
    assert saved.write_only == ["/account/token"]
    assert (json.loads(channel.files[user_config_path("demo-login")])["account"]["token"]) == "d-123"

    ready = await runtime.set_plugin_active("s1", "demo-login", True)
    assert ready["status"] == "valid"
