"""账号级插件目录 / 图标 / prepare-config 路由:形状、鉴权与错误映射。

只验证 HTTP 契约(响应形状、状态码、脱敏);目录与准备的内部语义由
``tests/test_plugin_catalog.py`` 覆盖。
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import zipfile
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.resources.builtin_plugins import BUILTIN_PLUGIN_NAMES
from blade_agent.host.resources.hub import HubError, InstalledItem
from blade_agent.host.resources.plugin_catalog import PluginCatalog
from blade_agent.host.resources.runtime import ResourceRuntime
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import resources

MANIFEST_DIALECT = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

PNG = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR"
    b"\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00"
    b"\x1f\x15\xc4\x89"
)


def package_bytes(name: str = "demo", *, metadata: dict | None = None, **files: bytes | str) -> bytes:
    manifest: dict[str, object] = {"$schema": MANIFEST_DIALECT, "name": name}
    if metadata:
        manifest["extensions"] = {"cn.com.bladeai.agent": metadata}
    contents: dict[str, bytes | str] = {"plugin.json": json.dumps(manifest)}
    contents.update(files)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        for relative, payload in contents.items():
            archive.writestr(relative, payload)
    return buf.getvalue()


def digest_of(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


class Hub:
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
        ]

    async def download(self, kind: str, name: str) -> bytes:
        self.downloads.append(name)
        payload = self.packages.get(name)
        if payload is None:
            raise HubError(f"{kind}/{name} 下载失败")
        return payload


class Channel:
    async def read_bytes(self, path: str) -> bytes | None:
        return None

    async def write_atomic(self, path: str, content: bytes) -> None:
        raise AssertionError("prepare-config 不得写用户配置")


class _Session:
    def __init__(self, user_id: str) -> None:
        self.user_id = user_id


class _Engine:
    def __init__(self, sessions: dict[str, _Session], resources_obj) -> None:
        self._sessions = sessions
        self.resources = resources_obj

    def get_session(self, session_id: str):
        return self._sessions.get(session_id)


def _client(engine, monkeypatch, *, user_id: str) -> TestClient:
    app = FastAPI()
    app.include_router(resources.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: AuthenticatedUser(
        user_id=user_id, username=user_id, avatar_url=None
    )
    monkeypatch.setattr(resources, "get_engine", lambda: engine)
    return TestClient(app)


def _token(monkeypatch, value: str | None) -> None:
    async def registry_token(auth):
        return value

    monkeypatch.setattr(resources, "_registry_token", registry_token)


def catalog_for(tmp_path, hub: Hub) -> PluginCatalog:
    return PluginCatalog(
        cache_root_for=lambda user_id: tmp_path / "user-cache" / user_id,
        client_factory=lambda token: hub,
    )


def runtime_for(tmp_path, index, hub: Hub) -> ResourceRuntime:
    runtime = ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / "runtime" / sid,
        runtime_state_display_path=lambda sid: tmp_path / "runtime" / sid,
        resource_meta_dir=lambda sid: tmp_path / "meta" / sid,
        resource_cache_dir=lambda sid: tmp_path / "cache" / sid,
        execution_runtime=None,
        token_for=lambda sid: asyncio.sleep(0, result="pat"),
        env_for=lambda sid: {},
        spawn_fork=lambda request: asyncio.sleep(0, result=ToolResult(output="")),
        plugin_selection=index.get_plugin_selection,
        select_plugin=index.set_plugin_selected,
        plugin_mutation=index.run_plugin_mutation,
        plugin_config_channel=lambda sid: Channel(),
        plugin_config_lock_root=lambda sid: tmp_path / "locks",
    )
    runtime.sync._client_factory = lambda token: hub
    return runtime


# ------------------------------------------------------------ 目录


def test_catalog_route_returns_plugins_with_exactly_the_locked_shape(monkeypatch, tmp_path):
    payload = package_bytes(
        "crm-a", metadata={"display_name": "客户系统", "icon": "icon.png"}, **{"icon.png": PNG}
    )
    hub = Hub({"crm-a": payload})
    engine = _Engine({}, SimpleNamespace(plugin_catalog=catalog_for(tmp_path, hub)))
    _token(monkeypatch, "pat")
    client = _client(engine, monkeypatch, user_id="ba-user")

    response = client.get("/api/plugins/catalog")

    assert response.status_code == 200
    plugins = response.json()["plugins"]
    assert [entry["name"] for entry in plugins] == sorted(entry["name"] for entry in plugins)
    entry = next(item for item in plugins if item["name"] == "crm-a")
    assert entry == {
        "name": "crm-a",
        "display_name": "客户系统",
        "icon": digest_of(payload),
        "installed": True,
    }
    assert {item["name"] for item in plugins} >= {"crm-a"} | BUILTIN_PLUGIN_NAMES


def test_catalog_route_maps_a_hub_outage_to_503(monkeypatch, tmp_path):
    hub = Hub({}, fail_installed=True)
    engine = _Engine({}, SimpleNamespace(plugin_catalog=catalog_for(tmp_path, hub)))
    _token(monkeypatch, "pat")
    client = _client(engine, monkeypatch, user_id="ba-user")

    response = client.get("/api/plugins/catalog")

    assert response.status_code == 503
    assert response.json()["detail"] == "插件商店暂不可用，请重试"


def test_catalog_route_lists_builtins_without_a_registry_token(monkeypatch, tmp_path):
    def explode(token: str) -> Hub:
        raise AssertionError("没有 registry token 时不得联系 Hub")

    catalog = PluginCatalog(
        cache_root_for=lambda user_id: tmp_path / "user-cache" / user_id,
        client_factory=explode,
    )
    engine = _Engine({}, SimpleNamespace(plugin_catalog=catalog))
    _token(monkeypatch, None)
    client = _client(engine, monkeypatch, user_id="ba-user")

    response = client.get("/api/plugins/catalog")

    assert response.status_code == 200
    plugins = response.json()["plugins"]
    assert {item["name"] for item in plugins} == set(BUILTIN_PLUGIN_NAMES)
    assert all(item["installed"] for item in plugins)


# ------------------------------------------------------------ 图标


def test_icon_route_serves_bytes_and_hides_missing_icons(monkeypatch, tmp_path):
    hub = Hub({
        "crm-a": package_bytes(
            "crm-a", metadata={"display_name": "客户系统", "icon": "icon.png"}, **{"icon.png": PNG}
        ),
        "plain": package_bytes("plain"),
    })
    catalog = catalog_for(tmp_path, hub)
    asyncio.run(catalog.list_for_user("ba-user", token="pat"))
    engine = _Engine({}, SimpleNamespace(plugin_catalog=catalog))
    _token(monkeypatch, "pat")
    client = _client(engine, monkeypatch, user_id="ba-user")

    response = client.get("/api/plugins/crm-a/icon")

    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    assert response.content == PNG
    assert "private" in response.headers["cache-control"]

    assert client.get("/api/plugins/plain/icon").status_code == 404
    assert client.get("/api/plugins/never-installed/icon").status_code == 404

    invalid = client.get("/api/plugins/not%20a%20name/icon")
    assert invalid.status_code == 404
    assert "not a name" not in invalid.text


# ------------------------------------------------------------ prepare-config


def test_prepare_config_route_returns_config_without_activating(monkeypatch, tmp_path):
    index = SessionIndex(tmp_path / "db")
    index.create("s1", "test", user_id="ba-user")
    hub = Hub({"demo": package_bytes("demo")})
    runtime = runtime_for(tmp_path, index, hub)
    engine = _Engine({"s1": _Session("ba-user")}, runtime)
    _token(monkeypatch, "pat")
    client = _client(engine, monkeypatch, user_id="ba-user")

    response = client.post("/api/sessions/s1/plugins/demo:prepare-config")

    assert response.status_code == 200
    body = response.json()
    assert body["plugin"] == "demo"
    assert body["config"]["state"] == "not_required"
    assert set(body["config"]) == {
        "state", "reason", "schema", "values", "write_only", "revision", "errors",
    }
    assert index.get_plugin_selection("s1") == set()


def test_prepare_config_route_404s_for_a_plugin_that_is_not_installed(monkeypatch, tmp_path):
    index = SessionIndex(tmp_path / "db")
    index.create("s1", "test", user_id="ba-user")
    runtime = runtime_for(tmp_path, index, Hub({"other": package_bytes("other")}))
    engine = _Engine({"s1": _Session("ba-user")}, runtime)
    _token(monkeypatch, "pat")
    client = _client(engine, monkeypatch, user_id="ba-user")

    response = client.post("/api/sessions/s1/plugins/ghost:prepare-config")

    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "plugin_config_unavailable"
    assert index.get_plugin_selection("s1") == set()


def test_prepare_config_route_maps_a_hub_outage_to_503(monkeypatch, tmp_path):
    index = SessionIndex(tmp_path / "db")
    index.create("s1", "test", user_id="ba-user")
    runtime = runtime_for(tmp_path, index, Hub({}, fail_installed=True))
    engine = _Engine({"s1": _Session("ba-user")}, runtime)
    _token(monkeypatch, "pat")
    client = _client(engine, monkeypatch, user_id="ba-user")

    response = client.post("/api/sessions/s1/plugins/demo:prepare-config")

    assert response.status_code == 503
    assert response.json()["detail"] == "插件商店暂不可用，请重试"


def test_prepare_config_route_requires_ownership(monkeypatch, tmp_path):
    index = SessionIndex(tmp_path / "db")
    index.create("s1", "test", user_id="owner")
    runtime = runtime_for(tmp_path, index, Hub({}))
    engine = _Engine({"s1": _Session("owner")}, runtime)
    _token(monkeypatch, "pat")
    client = _client(engine, monkeypatch, user_id="attacker")

    assert client.post("/api/sessions/s1/plugins/demo:prepare-config").status_code == 403
    assert client.post("/api/sessions/missing/plugins/demo:prepare-config").status_code == 404
