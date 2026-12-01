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

from blade_agent.host.resources.hub import HubError, InstalledItem
from blade_agent.host.resources.plugin_catalog import PluginCatalog
from blade_agent.host.resources.plugin_display import PluginDisplayError
from blade_agent.host.resources.store import PackageError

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
        ] + [InstalledItem("hooks", "guard", "d9", {})]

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
    assert set(listed) == set(packages) | {"official-doc-proofread"}

    assert listed["crm-a"].display_name == "客户系统"
    assert listed["crm-a"].icon == digest_of(packages["crm-a"])
    assert listed["crm-a"].installed is True
    assert listed["plain"].display_name is None and listed["plain"].icon is None


@pytest.mark.asyncio
async def test_catalog_without_a_registry_token_only_lists_bundled_plugins(tmp_path):
    def explode(token: str) -> Hub:
        pytest.fail("没有 registry token 时不得联系 Hub")

    catalog = PluginCatalog(
        cache_root_for=lambda user_id: tmp_path / "user-cache" / user_id,
        client_factory=explode,
    )

    entries = await catalog.list_for_user("ba-user", token=None)
    assert [entry.name for entry in entries] == ["official-doc-proofread"]
    assert not entries[0].default_enabled and not entries[0].file_openers[0].get("default")


@pytest.mark.asyncio
async def test_one_broken_package_only_degrades_itself(tmp_path):
    hub = Hub({
        "good": package_bytes(
            "good", metadata={"display_name": "好的", "icon": "icon.png"}, **{"icon.png": PNG}
        ),
        "broken": b"not a zip at all",
    })
    entries, complete = await catalog_for(tmp_path, hub).snapshot_for_user("ba-user", token="pat")
    assert complete
    listed = {entry.name: entry for entry in entries}

    assert listed["good"].display_name == "好的" and listed["good"].icon
    assert listed["broken"].as_dict()["file_openers_known"] is False
    assert listed["broken"].display_name is None and listed["broken"].icon is None


@pytest.mark.asyncio
async def test_catalog_still_offers_bundled_plugins_on_hub_outage(tmp_path):
    hub = Hub({}, fail_installed=True)
    entries = await catalog_for(tmp_path, hub).list_for_user("ba-user", token="pat")
    assert [entry.name for entry in entries] == ["official-doc-proofread"]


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

@pytest.mark.asyncio
async def test_schema_collection_does_not_block_package_preparation_and_closes_on_shutdown(tmp_path) -> None:
    from blade_agent.host.resources.go_plugins import GoPluginPublisher

    started = asyncio.Event()
    release = asyncio.Event()
    closed = asyncio.Event()

    class Publisher(GoPluginPublisher):
        async def request(self, operation, payload):
            if operation == "prepare-catalog":
                started.set()
                try:
                    await release.wait()
                finally:
                    closed.set()
            return {}

    publisher = Publisher(tmp_path)
    hub = Hub({"demo": package_bytes()})
    catalog = PluginCatalog(cache_root_for=lambda _: tmp_path / "cache", client_factory=lambda _: hub, publisher=publisher)
    package = await catalog.package_for_user("alice", "demo", token="token")
    assert package.is_dir()
    await asyncio.wait_for(started.wait(), 1)
    assert not release.is_set()
    await publisher.close()
    assert closed.is_set()


@pytest.mark.asyncio
async def test_account_publication_failure_is_retryable_without_false_success(tmp_path):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    hub = Hub({"demo": package_bytes()})
    publish = AsyncMock(side_effect=[OSError("internal publication failed"), None])
    publisher = SimpleNamespace(installed=publish, package=AsyncMock(), schedule_catalog=lambda *args: None)
    catalog = PluginCatalog(cache_root_for=lambda _: tmp_path, client_factory=lambda _: hub, publisher=publisher)
    with pytest.raises(HubError, match="publication unavailable"):
        await catalog.list_for_user("alice", token="token")
    assert hub.downloads == []
    entries = await catalog.list_for_user("alice", token="token")
    assert [entry.name for entry in entries] == ["demo", "official-doc-proofread"]
    assert publish.await_count == 2
    assert hub.downloads == ["demo"]


@pytest.mark.asyncio
async def test_catalog_exposes_file_openers_without_activation(tmp_path):
    opener = {"id": "proofread", "label": "公文校对", "extensions": [".docx"], "server": "proof", "resource": "ui://proof/editor", "default": True}
    hub = Hub({"demo": package_bytes(metadata={"file_openers": [opener]})})
    catalog = catalog_for(tmp_path, hub)
    entries = await catalog.list_for_user("user-a", token="token")
    assert entries[0].as_dict()["file_openers"] == [opener]


@pytest.mark.asyncio
async def test_catalog_exposes_default_enabled(tmp_path):
    hub = Hub({"proof": package_bytes("proof", metadata={"default_enabled": True}), "plain": package_bytes("plain")})
    entries = await catalog_for(tmp_path, hub).list_for_user("ba-user", token="pat")
    assert {entry.name: entry.as_dict()["default_enabled"] for entry in entries} == {"plain": False, "proof": True, "official-doc-proofread": False}


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["missing", "outage", "installed"])
async def test_bundled_plugin_never_publishes_a_partial_store_catalog(tmp_path, mode):
    from unittest.mock import Mock, AsyncMock

    name = "official-doc-proofread"
    hub = Hub({name: package_bytes(name, metadata={"default_enabled": True})}, fail_installed=mode == "outage")
    publisher = Mock(installed=AsyncMock(), package=AsyncMock())
    catalog = PluginCatalog(cache_root_for=lambda _: tmp_path, client_factory=lambda _: hub, publisher=publisher)
    result = await catalog.list_for_user("alice", token=None if mode == "missing" else "token")
    assert [p.name for p in result] == [name]
    assert result[0].file_openers[0]["id"] == "proofread" and not result[0].default_enabled
    assert not hub.downloads
    publisher.package.assert_not_awaited()
    if mode == "installed":
        publisher.installed.assert_awaited_once_with("user:alice", [item for item in await hub.installed() if item.kind == "plugins"])
    else:
        publisher.installed.assert_not_awaited()


@pytest.mark.asyncio
async def test_image_metadata_read_once_outside_event_loop(tmp_path, monkeypatch):
    import threading
    from blade_agent.host.resources import plugin_catalog

    loop = threading.get_ident()
    reads = []
    read_display = plugin_catalog._read_display

    def tracked(package):
        assert threading.get_ident() != loop
        reads.append(package.name)
        return read_display(package)

    monkeypatch.setattr(plugin_catalog, "_read_display", tracked)
    plugin_catalog._builtin_entries.cache_clear()
    try:
        catalog = catalog_for(tmp_path, Hub({}))
        await catalog.list_for_user("alice", token=None)
        await catalog.list_for_user("bob", token=None)
        assert reads == ["official-doc-proofread"]
    finally:
        plugin_catalog._builtin_entries.cache_clear()


@pytest.mark.asyncio
async def test_failed_updated_package_download_preserves_uncertainty_for_only_that_plugin(tmp_path, monkeypatch):
    opener = {"id": "edit", "label": "编辑", "extensions": [".csv"], "server": "csv", "resource": "ui://csv/edit"}
    hub = Hub({"csv": package_bytes("csv", metadata={"file_openers": [opener]})})
    catalog = catalog_for(tmp_path, hub)
    previous, complete = await catalog.snapshot_for_user("alice", token="pat")
    assert complete and next(p for p in previous if p.name == "csv").file_openers

    hub.packages["csv"] = package_bytes("csv", metadata={"display_name": "新版"})
    download = hub.download

    async def unavailable(*args):
        raise HubError("下载失败")

    monkeypatch.setattr(hub, "download", unavailable)
    entries, complete = await catalog.snapshot_for_user("alice", token="pat")
    assert complete
    assert {entry.name: entry.file_openers_known for entry in entries} == {"csv": False, "official-doc-proofread": True}

    monkeypatch.setattr(hub, "download", download)
    entries, complete = await catalog.snapshot_for_user("alice", token="pat")
    updated = next(entry for entry in entries if entry.name == "csv")
    assert complete and updated.file_openers_known and not updated.file_openers
