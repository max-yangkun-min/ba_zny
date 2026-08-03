"""browserd 端口文件时效与快路径 self-heal 的针对性测试（issue #1269/#1270/#1271）。

重点守：① read_browserd_host_port 优先读用户键——持久容器重建后只有用户键保证
指向新端口，老会话的会话键文件会指向旧端口（#1269）；② 无 user_id 时会话键兜底
不回退；③ 缓存命中快路径的 _ensure_browserd_alive：探测失败触发幂等的
_ensure_browserd（#1270 存量沙盒补注入 / #1271 OOM self-heal），探测结果带 TTL
缓存避免每个请求都 exec，功能关闭时全程空操作。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_browserd import (
    DockerBrowserdMixin,
    browserd_port_file,
    browserd_token_file,
    read_browserd_host_port,
    user_port_key,
)

# ----------------------------------------------------------------------
# issue #1269：端口文件读取优先级
# ----------------------------------------------------------------------


def test_read_port_prefers_user_key_over_stale_session_file() -> None:
    """容器重建后老会话的会话键停在旧端口，必须以用户键为准。"""
    sid, uid = "test-1269-stale-session", "u-1269-a"
    session_file = browserd_port_file(sid)
    user_file = browserd_port_file(user_port_key(uid))
    try:
        session_file.write_text("32770")  # 旧容器的端口（已失效）
        user_file.write_text("32771")  # 重建后由触发会话刷新的用户键
        assert read_browserd_host_port(sid, uid) == 32771
    finally:
        session_file.unlink(missing_ok=True)
        user_file.unlink(missing_ok=True)


def test_read_port_falls_back_to_session_file_when_user_file_missing() -> None:
    sid, uid = "test-1269-no-user-file", "u-1269-b"
    session_file = browserd_port_file(sid)
    browserd_port_file(user_port_key(uid)).unlink(missing_ok=True)
    try:
        session_file.write_text("49200")
        assert read_browserd_host_port(sid, uid) == 49200
    finally:
        session_file.unlink(missing_ok=True)


def test_read_port_without_user_id_uses_session_file() -> None:
    """直连 provider 的嵌入场景/测试没有 user_id，仍走会话键。"""
    sid = "test-1269-session-only"
    session_file = browserd_port_file(sid)
    try:
        session_file.write_text("49300")
        assert read_browserd_host_port(sid) == 49300
    finally:
        session_file.unlink(missing_ok=True)


# ----------------------------------------------------------------------
# issue #1270/#1271：缓存命中快路径的存活探测 + self-heal
# ----------------------------------------------------------------------


def _mixin(**config: Any) -> DockerBrowserdMixin:
    m = DockerBrowserdMixin()
    m._config = SimpleNamespace(**config)
    m._session_id = "test-alive"
    m.CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-alive"
    return m


def _container(exec_exit_code: int | Exception = 0) -> Any:
    """带调用计数的假容器；exec_exit_code 传异常时 exec_run 直接抛。"""
    calls: list[dict[str, Any]] = []

    def exec_run(**kwargs: Any) -> Any:
        calls.append(kwargs)
        if isinstance(exec_exit_code, Exception):
            raise exec_exit_code
        return SimpleNamespace(exit_code=exec_exit_code, output=b"")

    return SimpleNamespace(id="cid-alive-1", short_id="cid-alive-1", exec_run=exec_run, calls=calls)


def _spy_ensure_browserd(m: DockerBrowserdMixin) -> list[Any]:
    """替换 _ensure_browserd 为记录调用的桩，返回调用列表。"""
    heals: list[Any] = []

    async def fake_ensure(container: Any, sandbox_type: str = "default") -> None:
        heals.append((container, sandbox_type))

    m._ensure_browserd = fake_ensure  # type: ignore[method-assign]
    return heals


@pytest.mark.asyncio
async def test_alive_check_noop_when_feature_disabled() -> None:
    m = _mixin(browser_mirror_enabled=False)
    heals = _spy_ensure_browserd(m)
    container = _container(exec_exit_code=1)
    await m._ensure_browserd_alive(container)
    assert container.calls == []  # 功能关闭：连探测都不做
    assert heals == []


@pytest.mark.asyncio
async def test_alive_check_skips_heal_when_browserd_healthy() -> None:
    m = _mixin(browser_mirror_enabled=True)
    heals = _spy_ensure_browserd(m)
    container = _container(exec_exit_code=0)
    await m._ensure_browserd_alive(container)
    assert len(container.calls) == 1
    assert container.calls[0]["workdir"] == m.CONTAINER_SESSION_DIR
    assert heals == []  # 存活：不触发重注入


@pytest.mark.asyncio
async def test_token_read_uses_current_session_workdir() -> None:
    m = _mixin(browser_mirror_enabled=True)
    calls: list[dict[str, Any]] = []

    def exec_run(**kwargs: Any) -> Any:
        calls.append(kwargs)
        return SimpleNamespace(exit_code=0, output=b"test-token")

    async def to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
        return fn(*args, **kwargs)

    token_file = browserd_token_file(m._session_id)
    try:
        await m._publish_browserd_token(SimpleNamespace(exec_run=exec_run), to_thread)
        assert calls[0]["workdir"] == m.CONTAINER_SESSION_DIR
    finally:
        token_file.unlink(missing_ok=True)


@pytest.mark.asyncio
async def test_alive_check_heals_when_probe_fails() -> None:
    """#1271：browserd 被 OOM 杀掉（health 探测非零）→ 触发一次 _ensure_browserd。
    #1270 同机制：存量沙盒从未注入过 browserd，探测同样失败。"""
    m = _mixin(browser_mirror_enabled=True)
    heals = _spy_ensure_browserd(m)
    container = _container(exec_exit_code=1)
    await m._ensure_browserd_alive(container)
    assert heals == [(container, "default")]


@pytest.mark.asyncio
async def test_alive_check_heals_when_exec_raises() -> None:
    m = _mixin(browser_mirror_enabled=True)
    heals = _spy_ensure_browserd(m)
    container = _container(exec_exit_code=RuntimeError("docker 抖动"))
    await m._ensure_browserd_alive(container)
    assert heals == [(container, "default")]


@pytest.mark.asyncio
async def test_alive_check_result_cached_within_ttl() -> None:
    """TTL 内重复调用不再 exec 探测（快路径每个请求都会走，必须省掉重复开销）。"""
    m = _mixin(browser_mirror_enabled=True)
    _spy_ensure_browserd(m)
    container = _container(exec_exit_code=0)
    await m._ensure_browserd_alive(container)
    await m._ensure_browserd_alive(container)
    assert len(container.calls) == 1


@pytest.mark.asyncio
async def test_alive_check_failure_also_cached_within_ttl() -> None:
    """修复失败同样记 TTL：browserd 二进制缺失等场景不应每个请求都重试注入。"""
    m = _mixin(browser_mirror_enabled=True)
    heals = _spy_ensure_browserd(m)
    container = _container(exec_exit_code=1)
    await m._ensure_browserd_alive(container)
    await m._ensure_browserd_alive(container)
    assert len(container.calls) == 1
    assert len(heals) == 1


@pytest.mark.asyncio
async def test_persistent_cache_hit_runs_alive_check(tmp_path: Any) -> None:
    """docker.py 快路径回归：缓存命中且容器健康时必须调 _ensure_browserd_alive。"""
    from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxConfig

    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-alive-fastpath",
        config=SandboxConfig(image="blade-sandbox:default", browser_mirror_enabled=True),
    )
    cached = SimpleNamespace(
        id="cid-fast-1",
        short_id="cid-fast-1",
        status="running",
        attrs={"HostConfig": {"PidsLimit": 2048}},
    )
    provider._containers["default"] = cached
    checked: list[Any] = []

    async def fake_is_healthy(container: Any) -> bool:
        return True

    async def fake_alive(container: Any, sandbox_type: str = "default") -> None:
        checked.append((container, sandbox_type))

    provider._is_healthy = fake_is_healthy  # type: ignore[method-assign]
    provider._ensure_browserd_alive = fake_alive  # type: ignore[method-assign]

    result = await provider._ensure_persistent_container("default")
    assert result is cached
    assert checked == [(cached, "default")]


@pytest.mark.asyncio
async def test_ensure_browserd_noop_for_non_default_sandbox_type() -> None:
    """非 default 沙盒类型（skill 专用容器）不发布 browserd，避免覆盖 default 的
    用户级端口/token 文件、让镜像面板连错实例（PR review）。"""
    m = _mixin(browser_mirror_enabled=True)
    published: list[Any] = []

    async def fake_publish(container: Any, to_thread: Any) -> None:
        published.append(container)

    m._publish_browserd_host_port = fake_publish  # type: ignore[method-assign]
    m._resolve_browserd_binary = lambda: None  # 若真跑到注入会在这里止步
    container = _container(exec_exit_code=0)
    await m._ensure_browserd(container, "skill-xyz")
    assert published == []  # 非 default：整体空操作，不发布端口

    # alive 快路径同样对非 default 空操作（不探测）
    container2 = _container(exec_exit_code=1)
    await m._ensure_browserd_alive(container2, "skill-xyz")
    assert container2.calls == []
