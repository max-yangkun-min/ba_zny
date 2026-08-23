"""浏览器登录态持久化（WP4）的针对性测试。

重点守：① 开关关闭时不注入任何 profile 环境变量（保持临时 profile 现状）；
② 开启时下发 BROWSERD_PROFILE / BROWSERD_PROFILE_TTL；③ TTL 空值按「永不过期」
显式传 "0"（防止 Go 侧落回自己的 168h 默认值）；④ env 确实随 exec_run 下发。
profile 目录的 TTL 清理/锁清理逻辑在 browserd Go 单测（browserd/profile_test.go）。
"""

from __future__ import annotations

import io
import json
import tarfile
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.server.api_key_middleware import (
    SDK_PAT_COOKIE_NAME,
    SDK_PAT_COOKIE_PATH,
)

from blade_agent.host.sandbox._docker_browserd import (
    BROWSERD_AUTH_CONTAINER_PATH,
    BROWSERD_PROFILE_CONTAINER_PATH,
    DockerBrowserdMixin,
    _browser_auth_payloads,
)


def _mixin(**config: Any) -> DockerBrowserdMixin:
    m = DockerBrowserdMixin()
    m._config = SimpleNamespace(**config)
    m._session_id = "test-wp4"
    m.CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-wp4"
    return m


def test_browserd_env_disabled_by_default() -> None:
    m = _mixin(browser_persist_profile=False, browser_profile_ttl="168h")
    assert m._browserd_env() is None


def test_browserd_env_enabled() -> None:
    m = _mixin(browser_persist_profile=True, browser_profile_ttl="168h")
    assert m._browserd_env() == {
        "BROWSERD_PROFILE": BROWSERD_PROFILE_CONTAINER_PATH,
        "BROWSERD_PROFILE_TTL": "168h",
    }


@pytest.mark.parametrize("ttl", ["", "0", None])
def test_browserd_env_empty_ttl_means_no_expiry(ttl: str | None) -> None:
    # 空/0 = 永不过期：必须显式传 "0"，不传的话 Go 侧会落回自己的 168h 默认
    m = _mixin(browser_persist_profile=True, browser_profile_ttl=ttl)
    env = m._browserd_env()
    assert env is not None
    assert env["BROWSERD_PROFILE_TTL"] == "0"


@pytest.mark.asyncio
async def test_start_browserd_passes_env_to_exec_run() -> None:
    m = _mixin(browser_persist_profile=True, browser_profile_ttl="24h")
    captured: dict[str, Any] = {}

    def exec_run(**kwargs: Any) -> Any:
        captured.update(kwargs)
        return SimpleNamespace(exit_code=0, output=b"")

    async def to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
        return fn(*args, **kwargs)

    container = SimpleNamespace(exec_run=exec_run)
    await m._start_browserd_process(container, to_thread, "same-digest", "same-digest")  # type: ignore[arg-type]
    assert captured["environment"] == {
        "BROWSERD_PROFILE": BROWSERD_PROFILE_CONTAINER_PATH,
        "BROWSERD_PROFILE_TTL": "24h",
    }
    assert captured["workdir"] == m.CONTAINER_SESSION_DIR


@pytest.mark.asyncio
async def test_start_browserd_no_env_when_disabled() -> None:
    m = _mixin(browser_persist_profile=False)
    captured: dict[str, Any] = {}

    def exec_run(**kwargs: Any) -> Any:
        captured.update(kwargs)
        return SimpleNamespace(exit_code=0, output=b"")

    async def to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
        return fn(*args, **kwargs)

    container = SimpleNamespace(exec_run=exec_run)
    await m._start_browserd_process(container, to_thread, "same-digest", "same-digest")  # type: ignore[arg-type]
    assert captured["environment"] is None


@pytest.mark.asyncio
async def test_write_browser_auth_uses_private_persistent_file() -> None:
    m = _mixin(browser_persist_profile=False)
    browser_auth = {
        "token": "sk-blade-v3-current-user",
        "cookie_name": SDK_PAT_COOKIE_NAME,
        "cookie_path": SDK_PAT_COOKIE_PATH,
        "urls": ["http://host.docker.internal:8020"],
    }
    m._browser_auth_resolver = lambda: browser_auth
    captured: dict[str, Any] = {}

    def put_archive(path: str, data: bytes) -> None:
        captured.update(path=path, data=data)

    async def to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
        return fn(*args, **kwargs)

    await m._write_browser_auth(SimpleNamespace(put_archive=put_archive), to_thread)

    assert captured["path"] == "/root"
    with tarfile.open(fileobj=io.BytesIO(captured["data"]), mode="r") as archive:
        member = archive.getmember(BROWSERD_AUTH_CONTAINER_PATH.removeprefix("/root/"))
        payload = json.load(archive.extractfile(member))
    assert member.mode == 0o600
    assert payload == browser_auth


def test_engine_builds_browser_auth_from_internal_and_visible_urls() -> None:
    from blade_agent.host._engine_runtime import EngineRuntimeMixin

    runtime = EngineRuntimeMixin()
    runtime._resolve_tool_env = lambda _sid, _skill: {
        "BLADE_API_URL": "http://host.docker.internal:8020",
        "BLADE_API_TOKEN": "sk-blade-v3-current-user",
    }
    runtime._resolve_session_access_host = lambda _sid: SimpleNamespace(
        scheme="https",
        host="blade.example.com",
        port=8443,
    )

    assert runtime._browser_auth_for_session("session-1") == {
        "token": "sk-blade-v3-current-user",
        "cookie_name": SDK_PAT_COOKIE_NAME,
        "cookie_path": SDK_PAT_COOKIE_PATH,
        "urls": [
            "http://host.docker.internal:8020",
            "https://blade.example.com:8443",
        ],
    }


def test_engine_browser_auth_includes_public_agent_and_request_origin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import blade_agent.host._engine_runtime as runtime_module

    monkeypatch.setattr(
        runtime_module,
        "public_service_url",
        lambda name: "https://agent.example.com" if name == "agent" else None,
    )
    runtime = runtime_module.EngineRuntimeMixin()
    runtime._resolve_tool_env = lambda _sid, _skill: {
        "BLADE_API_URL": "http://host.docker.internal:8020",
    }
    runtime._resolve_session_access_host = lambda _sid: SimpleNamespace(
        scheme="https",
        host="alternate.example.com",
    )

    assert runtime._browser_auth_for_session("session-1")["urls"] == [
        "http://host.docker.internal:8020",
        "https://agent.example.com",
        "https://alternate.example.com",
    ]


def test_engine_keeps_browser_auth_urls_when_token_disappears() -> None:
    from blade_agent.host._engine_runtime import EngineRuntimeMixin

    runtime = EngineRuntimeMixin()
    runtime._resolve_tool_env = lambda _sid, _skill: {
        "BLADE_API_URL": "http://host.docker.internal:8020",
    }
    runtime._resolve_session_access_host = lambda _sid: None

    assert runtime._browser_auth_for_session("session-1") == {
        "token": "",
        "cookie_name": SDK_PAT_COOKIE_NAME,
        "cookie_path": SDK_PAT_COOKIE_PATH,
        "urls": ["http://host.docker.internal:8020"],
    }


@pytest.mark.asyncio
async def test_health_cache_still_refreshes_changed_browser_auth() -> None:
    m = _mixin()
    browser_auth = {
        "token": "sk-blade-v3-before-rotation",
        "cookie_name": SDK_PAT_COOKIE_NAME,
        "cookie_path": SDK_PAT_COOKIE_PATH,
        "urls": ["http://host.docker.internal:8020"],
    }
    m._browser_auth_resolver = lambda: browser_auth
    m._browserd_alive_until = {"healthy-browserd": float("inf")}
    archives: list[bytes] = []

    def put_archive(_path: str, data: bytes) -> None:
        archives.append(data)

    container = SimpleNamespace(
        id="healthy-browserd",
        short_id="healthy-browserd",
        put_archive=put_archive,
    )

    await m._ensure_browserd_alive(container)
    browser_auth["token"] = "sk-blade-v3-after-rotation"
    await m._ensure_browserd_alive(container)
    await m._ensure_browserd_alive(container)

    assert len(archives) == 2


@pytest.mark.asyncio
async def test_browser_auth_refresh_failure_does_not_block_cached_container() -> None:
    m = _mixin()

    def fail_resolve() -> dict[str, Any]:
        raise RuntimeError("temporary resolver failure")

    m._browser_auth_resolver = fail_resolve
    m._browserd_alive_until = {"healthy-browserd": float("inf")}
    container = SimpleNamespace(id="healthy-browserd", short_id="healthy-browserd")

    await m._ensure_browserd_alive(container)


@pytest.mark.asyncio
async def test_write_browser_auth_resolves_current_session_credentials() -> None:
    m = _mixin(browser_persist_profile=False)
    browser_auth = {
        "token": "sk-blade-v3-before-rotation",
        "cookie_name": SDK_PAT_COOKIE_NAME,
        "cookie_path": SDK_PAT_COOKIE_PATH,
        "urls": ["http://host.docker.internal:8020"],
    }
    m._browser_auth_resolver = lambda: browser_auth
    archives: list[bytes] = []

    def put_archive(_path: str, data: bytes) -> None:
        archives.append(data)

    async def to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
        return fn(*args, **kwargs)

    container = SimpleNamespace(put_archive=put_archive)
    await m._write_browser_auth(container, to_thread)
    browser_auth["token"] = "sk-blade-v3-after-rotation"
    await m._write_browser_auth(container, to_thread)
    browser_auth["token"] = ""
    await m._write_browser_auth(container, to_thread)

    tokens: list[str] = []
    for data in archives:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r") as archive:
            payload = json.load(
                archive.extractfile(BROWSERD_AUTH_CONTAINER_PATH.removeprefix("/root/"))
            )
            tokens.append(payload["token"])
    assert tokens == [
        "sk-blade-v3-before-rotation",
        "sk-blade-v3-after-rotation",
        "",
    ]


@pytest.mark.asyncio
async def test_browser_auth_deduplication_is_shared_by_container() -> None:
    first = _mixin(browser_persist_profile=False)
    second = _mixin(browser_persist_profile=False)
    first_auth = {
        "token": "sk-blade-v3-current-user",
        "cookie_name": SDK_PAT_COOKIE_NAME,
        "cookie_path": SDK_PAT_COOKIE_PATH,
        "urls": ["https://first.example.com:8020"],
    }
    second_auth = {
        "token": "sk-blade-v3-current-user",
        "cookie_name": SDK_PAT_COOKIE_NAME,
        "cookie_path": SDK_PAT_COOKIE_PATH,
        "urls": ["https://second.example.com:8020"],
    }
    first._browser_auth_resolver = lambda: first_auth
    second._browser_auth_resolver = lambda: second_auth
    archives: list[bytes] = []

    def put_archive(_path: str, data: bytes) -> None:
        archives.append(data)

    async def to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
        return fn(*args, **kwargs)

    container = SimpleNamespace(
        id="shared-browser-auth-container",
        short_id="shared-browser-auth-container",
        put_archive=put_archive,
    )
    _browser_auth_payloads.pop(container.id, None)

    await first._write_browser_auth(container, to_thread)
    await second._write_browser_auth(container, to_thread)
    await first._write_browser_auth(container, to_thread)

    assert len(archives) == 3
