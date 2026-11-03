"""插件显示名称与随包本地图标：包 → Host → API 的贯通与回退。"""

from __future__ import annotations

import asyncio
import io
import json
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.resources.hub import InstalledItem
from blade_agent.host.resources.plugin_display import (
    PluginDisplay,
    PluginDisplayError,
    icon_token,
    read_plugin_display,
    read_plugin_icon,
)
from blade_agent.host.resources.runtime import ResourceRuntime
from blade_agent.host.sessions.index import SessionIndex

MANIFEST_DIALECT = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

PNG = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR"
    + b"\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00"
    + b"\x1f\x15\xc4\x89"
)

WEBP = b"RIFF" + b"\x24\x00\x00\x00" + b"WEBPVP8 " + b"\x00" * 16


def manifest(name: str = "demo", **metadata: object) -> str:
    payload: dict[str, object] = {"$schema": MANIFEST_DIALECT, "name": name}
    if metadata:
        payload["extensions"] = {"cn.com.bladeai.agent": metadata}
    return json.dumps(payload)


def package_bytes(name: str = "demo", *, metadata: dict | None = None, **files: bytes | str) -> bytes:
    contents: dict[str, bytes | str] = {"plugin.json": manifest(name, **(metadata or {}))}
    contents.update(files)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        for relative, payload in contents.items():
            archive.writestr(relative, payload)
    return buf.getvalue()


class Hub:
    def __init__(self, package: bytes) -> None:
        self._package = package
        self.digest = "d1"

    async def installed(self) -> list[InstalledItem]:
        return [InstalledItem("plugins", "demo", self.digest, {})]

    async def download(self, kind: str, name: str) -> bytes:
        return self._package


def runtime_for(tmp_path: Path, index: SessionIndex, hub: Hub, *, prepare_mcp=None) -> ResourceRuntime:
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / "runtime" / sid,
        runtime_state_display_path=lambda sid: tmp_path / "runtime" / sid,
        resource_meta_dir=lambda sid: tmp_path / "meta" / sid,
        resource_cache_dir=lambda sid: tmp_path / "cache",
        execution_runtime=None,
        token_for=lambda sid: asyncio.sleep(0, result="token"),
        env_for=lambda sid: {},
        plugin_selection=index.get_plugin_selection,
        select_plugin=index.set_plugin_selected,
        plugin_mutation=index.run_plugin_mutation,
        prepare_mcp=prepare_mcp,
    )
    runtime.sync._client_factory = lambda token: hub
    return runtime


@pytest.fixture
def index(tmp_path):
    result = SessionIndex(tmp_path / "db")
    result.create("s1", "test", user_id="ba-user")
    return result


def test_display_metadata_is_read_from_the_agent_namespace():
    display = read_plugin_display(
        manifest(display_name="演示数据中心", icon="assets/icon.png").encode()
    )
    assert display == PluginDisplay(display_name="演示数据中心", icon="assets/icon.png")


def test_absent_or_foreign_metadata_falls_back_to_the_technical_id():
    assert read_plugin_display(manifest().encode()) == PluginDisplay()
    assert read_plugin_display(b"{not json") == PluginDisplay()
    other = json.dumps({
        "$schema": MANIFEST_DIALECT,
        "name": "demo",
        "extensions": {"com.example.other": {"display_name": "Nope"}},
    })
    assert read_plugin_display(other.encode()) == PluginDisplay()


def test_invalid_display_names_are_ignored():
    assert read_plugin_display(manifest(display_name="").encode()).display_name is None
    assert read_plugin_display(manifest(display_name="   ").encode()).display_name is None
    assert read_plugin_display(manifest(display_name=123).encode()).display_name is None
    assert (
        read_plugin_display(manifest(display_name="x" * 200).encode()).display_name is None
    )
    assert (
        read_plugin_display(manifest(display_name=" 演示 \n 数据中心 ").encode()).display_name
        == "演示 数据中心"
    )


@pytest.mark.parametrize(
    "icon",
    ["/etc/passwd", "../../secret.png", "https://example.com/icon.png", "a\\b.png", ""],
)
def test_unsafe_icon_paths_are_ignored(icon: str):
    assert read_plugin_display(manifest(icon=icon).encode()).icon is None


def test_leading_dot_slash_is_the_same_package_file():
    assert read_plugin_display(manifest(icon="./icon.png").encode()).icon == "icon.png"


def test_icon_token_is_absent_without_an_icon():
    assert icon_token(PluginDisplay(), "d1") is None
    assert icon_token(PluginDisplay(icon="icon.png"), "d1") == "d1"
    assert icon_token(PluginDisplay(icon="icon.png"), "") == "icon.png"


def test_package_icon_is_served_with_a_type_from_its_magic_bytes(tmp_path):
    (tmp_path / "icon.png").write_bytes(PNG)
    icon = read_plugin_icon(tmp_path, "icon.png")
    assert icon.content == PNG and icon.content_type == "image/png"

    (tmp_path / "icon.webp").write_bytes(WEBP)
    assert read_plugin_icon(tmp_path, "icon.webp").content_type == "image/webp"


def test_icon_is_refused_when_it_escapes_or_is_not_an_image(tmp_path):
    outside = tmp_path.parent / "outside.png"
    outside.write_bytes(PNG)
    package = tmp_path / "package"
    package.mkdir()
    (package / "link.png").symlink_to(outside)
    (package / "notes.txt").write_bytes(b"not an image")
    (package / "vector.svg").write_bytes(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>")

    with pytest.raises(PluginDisplayError):
        read_plugin_icon(package, "../outside.png")
    with pytest.raises(PluginDisplayError):
        read_plugin_icon(package, "link.png")
    with pytest.raises(PluginDisplayError):
        read_plugin_icon(package, "notes.txt")
    with pytest.raises(PluginDisplayError):
        read_plugin_icon(package, "vector.svg")
    for missing in ("missing.png", "/etc/passwd"):
        with pytest.raises(PluginDisplayError):
            read_plugin_icon(package, missing)


@pytest.mark.asyncio
async def test_prepared_plugin_exposes_display_name_and_icon(tmp_path, index):
    hub = Hub(package_bytes(metadata={"display_name": "演示数据中心", "icon": "icon.png"}, **{"icon.png": PNG}))
    runtime = runtime_for(tmp_path, index, hub)
    await runtime.set_plugin_active("s1", "demo", True)

    listed = (await runtime.list_plugins("s1"))[0]
    assert listed["name"] == "demo"
    assert listed["display_name"] == "演示数据中心"
    assert listed["icon"] == "d1"

    icon = runtime.plugin_icon("s1", "demo")
    assert icon.content == PNG and icon.content_type == "image/png"


@pytest.mark.asyncio
async def test_broken_icon_never_becomes_a_promise_the_client_cannot_keep(tmp_path, index):
    hub = Hub(package_bytes(metadata={"display_name": "演示数据中心", "icon": "icon.png"}))
    runtime = runtime_for(tmp_path, index, hub)
    await runtime.set_plugin_active("s1", "demo", True)

    listed = (await runtime.list_plugins("s1"))[0]
    assert listed["display_name"] == "演示数据中心"
    assert listed["icon"] is None
    with pytest.raises(PluginDisplayError):
        runtime.plugin_icon("s1", "demo")


@pytest.mark.asyncio
async def test_plugin_without_metadata_keeps_id_and_placeholder(tmp_path, index):
    hub = Hub(package_bytes())
    runtime = runtime_for(tmp_path, index, hub)
    await runtime.set_plugin_active("s1", "demo", True)

    listed = (await runtime.list_plugins("s1"))[0]
    assert listed["name"] == "demo" and listed["display_name"] is None and listed["icon"] is None
    with pytest.raises(PluginDisplayError):
        runtime.plugin_icon("s1", "demo")


@pytest.mark.asyncio
async def test_unprepared_plugin_has_no_icon_and_no_package_download(tmp_path, index):
    hub = Hub(package_bytes(metadata={"display_name": "演示数据中心", "icon": "icon.png"}, **{"icon.png": PNG}))
    runtime = runtime_for(tmp_path, index, hub)

    listed = (await runtime.list_plugins("s1"))[0]
    assert listed["display_name"] is None and listed["icon"] is None
    with pytest.raises(PluginDisplayError):
        runtime.plugin_icon("s1", "demo")


@pytest.mark.asyncio
async def test_display_fields_never_leak_into_activation_or_paths(tmp_path, index):
    hub = Hub(package_bytes(metadata={"display_name": "演示数据中心", "icon": "icon.png"}, **{"icon.png": PNG}))
    runtime = runtime_for(tmp_path, index, hub)
    result = await runtime.set_plugin_active("s1", "demo", True)

    assert result["name"] == "demo"
    assert "display_name" not in result and "icon" not in result
    assert runtime.store_for("s1").dir("plugins", "demo").is_dir()


@pytest.mark.asyncio
async def test_same_display_name_different_ids_stay_separate(tmp_path, index):
    class TwoPlugins(Hub):
        async def installed(self):
            return [
                InstalledItem("plugins", "crm-a", "d1", {}),
                InstalledItem("plugins", "crm-b", "d2", {}),
            ]

        async def download(self, kind, name):
            return package_bytes(name, metadata={"display_name": "客户系统", "icon": "icon.png"}, **{"icon.png": PNG})

    hub = TwoPlugins(b"")
    runtime = runtime_for(tmp_path, index, hub)
    await runtime.set_plugin_active("s1", "crm-a", True)
    await runtime.set_plugin_active("s1", "crm-b", True)

    listed = {item["name"]: item for item in await runtime.list_plugins("s1")}
    assert listed["crm-a"]["display_name"] == listed["crm-b"]["display_name"] == "客户系统"
    assert listed["crm-a"]["icon"] != listed["crm-b"]["icon"]
    assert runtime.plugin_icon("s1", "crm-a").content == runtime.plugin_icon("s1", "crm-b").content
    assert index.get_plugin_selection("s1") == {"crm-a", "crm-b"}


@pytest.mark.asyncio
async def test_icon_route_serves_png_and_maps_missing_icons_to_404(tmp_path, index, monkeypatch):
    from fastapi import HTTPException
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import resources as routes

    hub = Hub(package_bytes(metadata={"display_name": "演示数据中心", "icon": "icon.png"}, **{"icon.png": PNG}))
    runtime = runtime_for(tmp_path, index, hub)
    await runtime.set_plugin_active("s1", "demo", True)
    monkeypatch.setattr(routes, "get_engine", lambda: SimpleNamespace(resources=runtime))
    monkeypatch.setattr(routes, "_get_owned_session", lambda engine, sid, uid: index.get(sid))
    auth = AuthenticatedUser(user_id="ba-user", username="user", avatar_url=None, token="bearer")

    response = await routes.get_session_plugin_icon("s1", "demo", auth)
    assert response.body == PNG
    assert response.media_type == "image/png"
    assert "private" in response.headers["cache-control"]

    with pytest.raises(HTTPException) as missing:
        await routes.get_session_plugin_icon("s2", "demo", auth)
    assert missing.value.status_code == 404


def test_file_openers_ignore_invalid_entries_and_duplicates():
    good = {"id": "proofread", "label": "公文校对", "extensions": [".docx"], "server": "proof", "resource": "ui://proof/editor"}
    invalid = [None, 1, "bad"] + [
        {**good, key: value} for key, value in {
            "id": "UPPER", "label": "", "extensions": [".DOCX"],
            "server": "", "resource": "https://example.com",
        }.items()
    ]
    display = read_plugin_display(manifest(file_openers=invalid + [good, good]).encode())
    assert display.file_openers == (good,)
    many = [{**good, "id": f"opener-{i}"} for i in range(10)]
    assert len(read_plugin_display(manifest(file_openers=many).encode()).file_openers) == 8


@pytest.mark.parametrize("default", [True, False])
def test_file_opener_default_is_optional_boolean(default):
    opener = {"id": "proofread", "label": "公文校对", "extensions": [".docx"],
              "server": "proof", "resource": "ui://proof/editor", "default": default}
    assert read_plugin_display(manifest(file_openers=[opener]).encode()).file_openers == (opener,)


@pytest.mark.parametrize("default", [None, 1, "true", [], {}])
def test_file_opener_invalid_default_ignores_only_that_entry(default):
    opener = {"id": "proofread", "label": "公文校对", "extensions": [".docx"],
              "server": "proof", "resource": "ui://proof/editor"}
    entries = [{**opener, "default": default}, opener]
    assert read_plugin_display(manifest(file_openers=entries).encode()).file_openers == (opener,)
