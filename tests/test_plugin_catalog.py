"""账号级插件目录与「准备配置」:无会话展示元数据、图标与副作用边界。

覆盖 issue #2582 的后端契约:目录不依赖已激活会话(不启动沙盒、不读用户配置、
不发现 MCP),prepare-config 只做准备、不提交选择。
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import zipfile
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.resources.builtin_plugins import BUILTIN_PLUGIN_NAMES
from blade_agent.host.resources.hub import HubError, InstalledItem
from blade_agent.host.resources.plugin_catalog import PluginCatalog
from blade_agent.host.resources.plugin_config import (
    PluginConfigUnavailable,
)
from blade_agent.host.resources.plugin_display import PluginDisplayError
from blade_agent.host.resources.runtime import ResourceRuntime
from blade_agent.host.resources.store import PackageError
from blade_agent.host.sessions.index import SessionIndex

MANIFEST_DIALECT = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

PNG = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR"
    b"\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00"
    b"\x1f\x15\xc4\x89"
)

LOGIN_SCHEMA = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "required": ["token"],
    "properties": {"token": {"type": "string", "writeOnly": True, "minLength": 1}},
}


def manifest(name: str, metadata: dict | None = None) -> str:
    payload: dict[str, object] = {"$schema": MANIFEST_DIALECT, "name": name}
    if metadata:
        payload["extensions"] = {"cn.com.bladeai.agent": metadata}
    return json.dumps(payload)


def package_bytes(
    name: str = "demo",
    *,
    metadata: dict | None = None,
    schema: dict | None = None,
    **files: bytes | str,
) -> bytes:
    contents: dict[str, bytes | str] = {"plugin.json": manifest(name, metadata)}
    if schema is not None:
        contents["cn.com.bladeai.agent/config.schema.json"] = json.dumps(schema)
    contents.update(files)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        for relative, payload in contents.items():
            archive.writestr(relative, payload)
    return buf.getvalue()


def digest_of(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


class Hub:
    """Stands in for :class:`HubClient`: counts every download it serves."""

    def __init__(self, packages: dict[str, bytes], *, fail_installed: bool = False) -> None:
        self.packages = packages
        self.fail_installed = fail_installed
        self.downloads: list[str] = []

    async def installed(self) -> list[InstalledItem]:
        if self.fail_installed:
            raise HubError("GET /api/registry/installed 传输失败")
        return [
            InstalledItem("plugins", name, digest_of(payload), {})
            for name, payload in self.packages.items()
        ] + [InstalledItem("workflows", "flow", "d9", {})]

    async def download(self, kind: str, name: str) -> bytes:
        self.downloads.append(name)
        payload = self.packages.get(name)
        if payload is None:
            raise HubError(f"{kind}/{name} 下载失败")
        return payload


def catalog_for(tmp_path: Path, hub: Hub, *, max_downloads: int = 4) -> PluginCatalog:
    return PluginCatalog(
        cache_root_for=lambda user_id: tmp_path / "user-cache" / user_id,
        client_factory=lambda token: hub,
        max_downloads=max_downloads,
    )


# ------------------------------------------------------------ 目录


@pytest.mark.asyncio
async def test_catalog_lists_installed_plugins_with_display_metadata(tmp_path):
    packages = {
        "crm-a": package_bytes(
            "crm-a", metadata={"display_name": "客户系统", "icon": "icon.png"}, **{"icon.png": PNG}
        ),
        "plain": package_bytes("plain"),
    }
    hub = Hub(packages)
    catalog = catalog_for(tmp_path, hub)

    entries = await catalog.list_for_user("ba-user", token="pat")
    listed = {entry.name: entry for entry in entries}

    assert [entry.name for entry in entries] == sorted(listed)
    assert set(listed) == set(packages) | BUILTIN_PLUGIN_NAMES

    assert listed["crm-a"].display_name == "客户系统"
    assert listed["crm-a"].icon == digest_of(packages["crm-a"])
    assert listed["crm-a"].installed is True
    assert listed["plain"].display_name is None and listed["plain"].icon is None


@pytest.mark.asyncio
async def test_catalog_lists_builtins_without_any_registry_token(tmp_path):
    def explode(token: str) -> Hub:
        pytest.fail("没有 registry token 时不得联系 Hub")

    catalog = PluginCatalog(
        cache_root_for=lambda user_id: tmp_path / "user-cache" / user_id,
        client_factory=explode,
    )

    entries = await catalog.list_for_user("ba-user", token=None)

    assert [entry.name for entry in entries] == sorted(BUILTIN_PLUGIN_NAMES)
    assert {entry.name for entry in entries} == set(BUILTIN_PLUGIN_NAMES)
    assert all(entry.installed for entry in entries)
    mock_center = next(entry for entry in entries if entry.name == "mock-center")
    assert mock_center.display_name == "演示数据中心"
    assert mock_center.icon


@pytest.mark.asyncio
async def test_one_broken_package_only_degrades_itself(tmp_path):
    hub = Hub({
        "good": package_bytes(
            "good", metadata={"display_name": "好的", "icon": "icon.png"}, **{"icon.png": PNG}
        ),
        "broken": b"not a zip at all",
    })
    entries = await catalog_for(tmp_path, hub).list_for_user("ba-user", token="pat")
    listed = {entry.name: entry for entry in entries}

    assert listed["good"].display_name == "好的" and listed["good"].icon
    assert listed["broken"].display_name is None and listed["broken"].icon is None
    # 其余条目(含内置)不受影响
    assert listed["mock-center"].display_name == "演示数据中心"


@pytest.mark.asyncio
async def test_catalog_maps_a_hub_outage_instead_of_lying(tmp_path):
    hub = Hub({}, fail_installed=True)
    with pytest.raises(HubError):
        await catalog_for(tmp_path, hub).list_for_user("ba-user", token="pat")


@pytest.mark.asyncio
async def test_cached_packages_are_never_downloaded_twice(tmp_path):
    hub = Hub({
        "crm-a": package_bytes("crm-a"),
        "crm-b": package_bytes("crm-b"),
    })
    catalog = catalog_for(tmp_path, hub)

    await catalog.list_for_user("ba-user", token="pat")
    assert sorted(hub.downloads) == ["crm-a", "crm-b"]

    await catalog.list_for_user("ba-user", token="pat")
    # 已在本机缓存里的包不再下载;内置插件始终走本地包。
    assert sorted(hub.downloads) == ["crm-a", "crm-b"]


@pytest.mark.asyncio
async def test_inline_downloads_are_bounded(tmp_path):
    class SlowHub(Hub):
        def __init__(self, packages: dict[str, bytes], *, delay: float) -> None:
            super().__init__(packages)
            self.delay = delay
            self.active = 0
            self.peak = 0

        async def download(self, kind: str, name: str) -> bytes:
            self.active += 1
            self.peak = max(self.peak, self.active)
            try:
                await asyncio.sleep(self.delay)
                return await super().download(kind, name)
            finally:
                self.active -= 1

    hub = SlowHub({f"p{i}": package_bytes(f"p{i}") for i in range(6)}, delay=0.01)
    await catalog_for(tmp_path, hub, max_downloads=2).list_for_user("ba-user", token="pat")

    assert sorted(hub.downloads) == [f"p{i}" for i in range(6)]
    assert hub.peak <= 2


# ------------------------------------------------------------ 图标


@pytest.mark.asyncio
async def test_icon_is_served_from_the_account_cache(tmp_path):
    package = package_bytes(
        "crm-a", metadata={"display_name": "客户系统", "icon": "icon.png"}, **{"icon.png": PNG}
    )
    catalog = catalog_for(tmp_path, Hub({"crm-a": package}))
    await catalog.list_for_user("ba-user", token="pat")

    icon = catalog.icon_for_user("ba-user", "crm-a")
    assert icon.content == PNG
    assert icon.content_type == "image/png"


def test_builtin_icon_works_before_any_catalog_read(tmp_path):
    catalog = catalog_for(tmp_path, Hub({}))

    icon = catalog.icon_for_user("ba-user", "mock-center")
    assert icon.content.startswith(b"\x89PNG")
    assert icon.content_type == "image/png"


@pytest.mark.asyncio
async def test_icon_is_unavailable_without_a_cached_package_or_icon(tmp_path):
    catalog = catalog_for(tmp_path, Hub({"plain": package_bytes("plain")}))
    await catalog.list_for_user("ba-user", token="pat")

    with pytest.raises(PluginDisplayError):
        catalog.icon_for_user("ba-user", "plain")
    with pytest.raises(PluginDisplayError):
        catalog.icon_for_user("ba-user", "never-installed")


def test_icon_refuses_an_invalid_resource_name(tmp_path):
    catalog = catalog_for(tmp_path, Hub({}))

    with pytest.raises(PackageError):
        catalog.icon_for_user("ba-user", "../../etc/passwd")


# ------------------------------------------------------------ 准备配置(不激活)


class Channel:
    """Stand-in for the sandbox Home; counts every access."""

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
) -> ResourceRuntime:
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / "runtime" / sid,
        runtime_state_display_path=lambda sid: tmp_path / "runtime" / sid,
        resource_meta_dir=lambda sid: tmp_path / "meta" / sid,
        resource_cache_dir=lambda sid: tmp_path / "cache" / sid,
        execution_runtime=None,
        token_for=lambda sid: asyncio.sleep(0, result="token"),
        env_for=lambda sid: {},
        spawn_fork=lambda request: asyncio.sleep(0, result=ToolResult(output="")),
        plugin_selection=index.get_plugin_selection,
        select_plugin=index.set_plugin_selected,
        plugin_mutation=index.run_plugin_mutation,
        prepare_mcp=prepare_mcp,
        plugin_config_channel=lambda sid: channel,
        plugin_config_lock_root=lambda sid: tmp_path / "locks",
        plugin_catalog=catalog_for(tmp_path, hub),
    )
    runtime.sync._client_factory = lambda token: hub
    return runtime


@pytest.fixture
def index(tmp_path):
    result = SessionIndex(tmp_path / "db")
    result.create("s1", "test", user_id="ba-user")
    return result


async def _token() -> str | None:
    return "pat"


@pytest.mark.asyncio
async def test_prepare_config_prepares_the_package_without_activating(tmp_path, index):
    hub = Hub({"demo": package_bytes("demo", schema=LOGIN_SCHEMA, **{"skills/greet/SKILL.md": "---\nname: greet\n---\nhi"})})
    prepared_mcp: list[str] = []

    async def prepare_mcp(session_id, name, package):
        prepared_mcp.append(name)

    channel = Channel()
    runtime = runtime_for(tmp_path, index, hub, channel, prepare_mcp=prepare_mcp)

    state = await runtime.prepare_plugin_config("s1", "demo", registry_token_for=_token)

    assert channel.reads == 1 and channel.writes == 0  # 只读配置
    store = runtime.store_for("s1")
    assert store.get("plugins", "demo") is not None  # 包已准备
    assert state.state == "required"  # 只有读配置,缺必填项
    assert state.as_dict().keys() == (await runtime.config.read("s1", "demo")).as_dict().keys()
    # 只准备,不激活
    assert index.get_plugin_selection("s1") == set()
    # 缺配置时必须打上和激活路径同一个 config-required 标记:包与 Skill 投影已经落
    # 地,不打标记它们就会进「本次会话已加载技能」,而插件根本没被启用。
    assert [status.status for status in store.plugin_statuses()] == ["config-required"]
    assert runtime.pending_plugin_config("s1") == {"demo"}
    assert prepared_mcp == []


@pytest.mark.asyncio
async def test_prepare_config_requires_the_plugin_in_the_install_list(tmp_path, index):
    hub = Hub({"other": package_bytes("other")})
    runtime = runtime_for(tmp_path, index, hub, Channel())

    with pytest.raises(PluginConfigUnavailable) as unavailable:
        await runtime.prepare_plugin_config("s1", "demo", registry_token_for=_token)

    assert unavailable.value.code == "plugin_config_unavailable"
    assert runtime.store_for("s1").get("plugins", "demo") is None
    assert index.get_plugin_selection("s1") == set()


@pytest.mark.asyncio
async def test_prepare_config_reports_a_hub_outage(tmp_path, index):
    hub = Hub({}, fail_installed=True)
    runtime = runtime_for(tmp_path, index, hub, Channel())

    with pytest.raises(HubError):
        await runtime.prepare_plugin_config("s1", "demo", registry_token_for=_token)


@pytest.mark.asyncio
async def test_prepare_config_maps_a_broken_package_without_leaking_details(tmp_path, index):
    hub = Hub({"demo": b"<html>not a package</html>"})
    runtime = runtime_for(tmp_path, index, hub, Channel())

    with pytest.raises(PluginConfigUnavailable) as unavailable:
        await runtime.prepare_plugin_config("s1", "demo", registry_token_for=_token)

    assert unavailable.value.code == "plugin_config_unavailable"
    assert unavailable.value.message == "插件暂不可用，请重试"
    assert runtime.store_for("s1").plugin_statuses() == []
    assert index.get_plugin_selection("s1") == set()


@pytest.mark.asyncio
async def test_prepare_config_for_a_builtin_needs_no_registry_token(tmp_path, index):
    hub = Hub({}, fail_installed=True)
    runtime = runtime_for(tmp_path, index, hub, Channel())

    async def no_token() -> str | None:
        return None

    state = await runtime.prepare_plugin_config("s1", "demo-login", registry_token_for=no_token)

    assert state.state == "required"
    assert runtime.store_for("s1").get("plugins", "demo-login") is not None
    assert index.get_plugin_selection("s1") == set()
    # 缺配置的包其 Skill 投影必须被挡住,直到配置补齐。
    assert [status.status for status in runtime.store_for("s1").plugin_statuses()] == ["config-required"]


@pytest.mark.asyncio
async def test_prepare_config_unhides_skills_once_configuration_is_complete(tmp_path, index):
    """配置补齐后准备一次,必须把 config-required 标记清掉。

    同一个包可能因为上一次缺配置留下过标记(用户取消了、或刚填完没提交激活)。
    标记留着会让一个已经可用的插件一直被挡在「已加载技能」之外。
    """
    hub = Hub({"demo": package_bytes("demo", schema=LOGIN_SCHEMA)})
    channel = Channel()
    runtime = runtime_for(tmp_path, index, hub, channel)

    await runtime.prepare_plugin_config("s1", "demo", registry_token_for=_token)
    assert runtime.pending_plugin_config("s1") == {"demo"}

    # 服务端文件名固定,并发布一条完整配置。
    await runtime.config.update(
        "s1",
        "demo",
        expected_revision=None,
        set_values=[{"path": "/token", "value": "t-1"}],
        remove=[],
    )
    state = await runtime.prepare_plugin_config("s1", "demo", registry_token_for=_token)

    assert state.state == "configured"
    assert runtime.pending_plugin_config("s1") == set()
