"""appmirrord 缓存命中快路径（_ensure_appmirrord_alive）的针对性测试。

跟 tests/test_browserd_ensure.py 是同一套关注点（browserd 那边先有的模式，见
该文件头注释），这里补 appmirrord 侧同名逻辑：① 探测失败触发幂等的
_ensure_appmirrord self-heal；② 探测结果带 TTL 缓存避免每个请求都 exec；
③ 探活通过时也要重新发布宿主侧端口/token 文件——这两个文件可能被
tmpfiles 清理或运维手动删除，之前只有真正重新拉起/注入二进制时
（_ensure_appmirrord）才会发布，容器里的 appmirrord 其实一直正常运行，
后端代理却因为读不到这两个文件永远返回 503 或者带着空 token 鉴权失败
（Codex review on PR #1832 指出）。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_appmirrord import (
    APPMIRRORD_PORT,
    DockerAppmirrordMixin,
    appmirrord_port_file,
    appmirrord_token_file,
)
from blade_agent.host.sandbox._docker_browserd import user_port_key


def _mixin(**config: Any) -> DockerAppmirrordMixin:
    m = DockerAppmirrordMixin()
    m._config = SimpleNamespace(**config)
    m._session_id = "test-appmirrord-alive"
    m.CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-appmirrord-alive"
    return m


def _container(exec_exit_code: int | Exception = 0, host_port: int = 34567) -> Any:
    """带调用计数的假容器；exec_exit_code 传异常时 exec_run 直接抛。

    同时实现 reload()/attrs，供 _publish_appmirrord_host_port 使用；exec_run
    对 `cat <token路径>` 这类调用返回非空 token，避免 _publish_appmirrord_token
    内部的重试循环（找不到 token 时最多重试 5 次、每次 sleep 0.2s）拖慢测试。
    """
    calls: list[dict[str, Any]] = []

    def exec_run(**kwargs: Any) -> Any:
        calls.append(kwargs)
        if isinstance(exec_exit_code, Exception):
            raise exec_exit_code
        cmd = kwargs.get("cmd") or []
        if isinstance(cmd, list) and cmd[:1] == ["cat"]:
            return SimpleNamespace(exit_code=0, output=b"test-appmirrord-token")
        return SimpleNamespace(exit_code=exec_exit_code, output=b"")

    def reload() -> None:
        pass

    return SimpleNamespace(
        id="cid-appmirrord-alive-1",
        short_id="cid-appmirrord-alive-1",
        exec_run=exec_run,
        reload=reload,
        attrs={
            "NetworkSettings": {
                "Ports": {f"{APPMIRRORD_PORT}/tcp": [{"HostPort": str(host_port)}]}
            }
        },
        calls=calls,
    )


def _spy_ensure_appmirrord(m: DockerAppmirrordMixin) -> list[Any]:
    heals: list[Any] = []

    async def fake_ensure(container: Any, sandbox_type: str = "default") -> None:
        heals.append((container, sandbox_type))

    m._ensure_appmirrord = fake_ensure  # type: ignore[method-assign]
    return heals


@pytest.mark.asyncio
async def test_alive_check_heals_when_probe_fails() -> None:
    m = _mixin()
    heals = _spy_ensure_appmirrord(m)
    container = _container(exec_exit_code=1)
    await m._ensure_appmirrord_alive(container)
    assert heals == [(container, "default")]


@pytest.mark.asyncio
async def test_alive_check_heals_when_exec_raises() -> None:
    m = _mixin()
    heals = _spy_ensure_appmirrord(m)
    container = _container(exec_exit_code=RuntimeError("docker 抖动"))
    await m._ensure_appmirrord_alive(container)
    assert heals == [(container, "default")]


@pytest.mark.asyncio
async def test_alive_check_result_cached_within_ttl() -> None:
    """TTL 内重复调用不再 exec 探测。"""
    m = _mixin()
    _spy_ensure_appmirrord(m)
    container = _container(exec_exit_code=0)
    await m._ensure_appmirrord_alive(container)
    calls_after_first = len(container.calls)
    await m._ensure_appmirrord_alive(container)
    assert len(container.calls) == calls_after_first


@pytest.mark.asyncio
async def test_alive_check_republishes_endpoint_metadata_when_healthy() -> None:
    """真实存在的坑（Codex review 指出）：宿主侧端口/token 文件被外部删除，
    容器里的 appmirrord 其实一直健康——探活通过的快路径也必须重新发布这两个
    文件，不能只在真正触发 self-heal（_ensure_appmirrord）时才发布。"""
    m = _mixin()
    _spy_ensure_appmirrord(m)
    m._user_id = "u-appmirrord-alive-1"
    port_file = appmirrord_port_file(m._session_id)
    user_port_file = appmirrord_port_file(user_port_key(m._user_id))
    token_file = appmirrord_token_file(m._session_id)
    port_file.unlink(missing_ok=True)
    user_port_file.unlink(missing_ok=True)
    token_file.unlink(missing_ok=True)
    try:
        container = _container(exec_exit_code=0, host_port=45678)
        await m._ensure_appmirrord_alive(container)

        assert port_file.read_text() == "45678", (
            "探活通过时也应该重新发布宿主端口文件，不能只信任探测通过就跳过"
        )
        assert user_port_file.read_text() == "45678"
        assert token_file.read_text() == "test-appmirrord-token"
    finally:
        port_file.unlink(missing_ok=True)
        user_port_file.unlink(missing_ok=True)
        token_file.unlink(missing_ok=True)


@pytest.mark.asyncio
async def test_ensure_appmirrord_alive_noop_for_non_default_sandbox_type() -> None:
    m = _mixin()
    heals = _spy_ensure_appmirrord(m)
    container = _container(exec_exit_code=0)
    await m._ensure_appmirrord_alive(container, "skill-xyz")
    assert container.calls == []
    assert heals == []
