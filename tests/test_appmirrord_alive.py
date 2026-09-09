"""appmirrord 缓存命中快路径（_ensure_appmirrord_alive）的针对性测试。

跟 tests/test_browserd_ensure.py 是同一套关注点（browserd 那边先有的模式，见
该文件头注释），这里补 appmirrord 侧同名逻辑：① 探测失败触发幂等的
_ensure_appmirrord self-heal；② 探测结果带 TTL 缓存避免每个请求都 exec；
③ 探活通过时也要重新发布宿主侧端口文件——这个文件可能被 tmpfiles 清理或
运维手动删除，之前只有真正重新拉起/注入二进制时（_ensure_appmirrord）
才会发布，容器里的 appmirrord 其实一直正常运行，后端代理却因为读不到这个
文件永远返回 503（Codex review on PR #1832 指出）。全局 token 现在是宿主侧
自己生成、缓存的值，不再从容器里读，这条快路径没有"重新发布 token"的动作
（见 _docker_appmirrord.py 的 _ensure_global_token 头注释）。
"""

from __future__ import annotations

import hashlib
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_appmirrord import (
    APPMIRRORD_PORT,
    DockerAppmirrordMixin,
    appmirrord_port_file,
    appmirrord_session_token_file,
    configure_appmirrord_token_dir,
)
from blade_agent.host.sandbox._docker_appmirrord import user_port_key


def _mixin(**config: Any) -> DockerAppmirrordMixin:
    m = DockerAppmirrordMixin()
    m._config = SimpleNamespace(**config)
    m._session_id = "test-appmirrord-alive"
    m.CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-appmirrord-alive"
    return m


def _container(
    exec_exit_code: int | Exception = 0,
    host_port: int = 34567,
    boot_id: str = "boot-1",
    token_fingerprint: str | None = None,
) -> Any:
    """带调用计数的假容器；exec_exit_code 传异常时 exec_run 直接抛。

    同时实现 reload()/attrs，供 _publish_appmirrord_host_port 使用。健康探针
    的 exec_run 现在会解析响应体里的 boot_id（见 _ensure_appmirrord_alive），
    这里返回跟真实 /health 一致的 JSON 形状；同一个假容器多次调用
    _ensure_appmirrord_alive 时 boot_id 保持不变，模拟"同一个 appmirrord
    实例一直健康运行"。
    """
    calls: list[dict[str, Any]] = []

    def exec_run(**kwargs: Any) -> Any:
        calls.append(kwargs)
        if isinstance(exec_exit_code, Exception):
            raise exec_exit_code
        fingerprint = token_fingerprint or hashlib.sha256(b"global-token").hexdigest()
        body = (
            f'{{"data":{{"ok":true,"boot_id":"{boot_id}",'
            f'"token_fingerprint":"{fingerprint}"}}}}'
        ).encode()
        return SimpleNamespace(exit_code=exec_exit_code, output=body)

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


@pytest.fixture(autouse=True)
def _stable_global_token(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    configure_appmirrord_token_dir(tmp_path / "appmirrord-tokens")
    monkeypatch.setattr(
        DockerAppmirrordMixin, "_ensure_global_token", lambda self: "global-token"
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
async def test_identity_rejection_bypasses_alive_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """宿主 health 403 标记必须让下一次 provider 探活绕过 TTL。"""
    from blade_agent.host.sandbox import _docker_appmirrord as mod

    m = _mixin()
    m._appmirrord_alive_until = {"cid-appmirrord-alive-1": float("inf")}
    container = _container(exec_exit_code=0, host_port=34567)
    port_file = appmirrord_port_file(m._session_id)
    port_file.write_text("34567")
    monkeypatch.setattr(mod, "_appmirrord_force_recovery_ports", {34567})
    try:
        await m._ensure_appmirrord_alive(container)

        assert len(container.calls) == 1
        assert mod._appmirrord_force_recovery_ports == set()
    finally:
        port_file.unlink(missing_ok=True)


@pytest.mark.asyncio
async def test_alive_check_republishes_endpoint_metadata_when_healthy() -> None:
    """真实存在的坑（Codex review 指出）：宿主侧端口文件被外部删除，容器里的
    appmirrord 其实一直健康——探活通过的快路径也必须重新发布这个文件，不能
    只在真正触发 self-heal（_ensure_appmirrord）时才发布。"""
    m = _mixin()
    _spy_ensure_appmirrord(m)
    m._user_id = "u-appmirrord-alive-1"
    port_file = appmirrord_port_file(m._session_id)
    user_port_file = appmirrord_port_file(user_port_key(m._user_id))
    port_file.unlink(missing_ok=True)
    user_port_file.unlink(missing_ok=True)
    try:
        container = _container(exec_exit_code=0, host_port=45678)
        await m._ensure_appmirrord_alive(container)

        assert port_file.read_text() == "45678", (
            "探活通过时也应该重新发布宿主端口文件，不能只信任探测通过就跳过"
        )
        assert user_port_file.read_text() == "45678"
    finally:
        port_file.unlink(missing_ok=True)
        user_port_file.unlink(missing_ok=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("token_fingerprint", ["different", "missing"])
async def test_alive_check_restarts_when_global_token_differs(
    token_fingerprint: str,
) -> None:
    """token 文件内容变化或丢失后生成新值时，健康的旧进程也必须安全重启。"""
    m = _mixin()
    heals = _spy_ensure_appmirrord(m)
    container = _container(exec_exit_code=0, token_fingerprint=token_fingerprint)

    await m._ensure_appmirrord_alive(container, force=True)

    assert heals == [(container, "default")]


@pytest.mark.asyncio
async def test_alive_check_clears_cached_session_tokens_when_boot_id_changes() -> None:
    """真实存在的坑（Codex review 指出）：appmirrord 自愈重启（或者二进制
    升级触发的重启）之后，它进程内存里的 per-session token 登记表是空的，
    但宿主侧 ensure_appmirrord_session_token 的缓存不知道这件事，会继续
    拿着重启前缓存的旧值注入进 computer CLI，被新实例一律拒绝，"电脑镜像"
    功能对这个 session 就此失效，直到宿主自己的进程也重启。验证：探活时
    发现 boot_id 变了（同一个容器，前后两次探活拿到不同的值，模拟 appmirrord
    在这中间重启过），应该清空**这个 host_port 下**缓存的 session token；
    另一个 host_port（模拟同一台宿主机上另一个用户/容器）的缓存不该被这次
    清理误伤——第一版实现是无差别 clear() 整张表，被 Codex review 指出会
    误伤其它用户/容器还在正常运行的 session。"""
    from blade_agent.host.sandbox import _docker_appmirrord as mod

    mod._session_tokens.clear()
    mod._appmirrord_boot_ids.clear()
    mod._session_tokens[(34567, "test-appmirrord-alive")] = "stale-token-this-container"
    mod._session_tokens[(99999, "other-user-other-container")] = "unrelated-token"
    persisted = appmirrord_session_token_file("persisted-before-host-restart", 34567)
    persisted.parent.mkdir(parents=True, exist_ok=True)
    persisted.write_text("persisted-token")
    unrelated_persisted = appmirrord_session_token_file(
        "other-user-other-container", 99999
    )
    unrelated_persisted.parent.mkdir(parents=True, exist_ok=True)
    unrelated_persisted.write_text("unrelated-token")

    m = _mixin()
    _spy_ensure_appmirrord(m)
    container = _container(
        exec_exit_code=0, host_port=34567, boot_id="boot-before-restart"
    )
    await m._ensure_appmirrord_alive(container)
    assert (34567, "test-appmirrord-alive") in mod._session_tokens, (
        "第一次看到这个容器（之前没有记录过 boot_id），不应该当成重启处理"
    )

    # 强制让 TTL 过期，模拟下一次探活真的会再 exec 一次而不是命中缓存。
    m._appmirrord_alive_until[
        getattr(container, "id", None) or getattr(container, "short_id", "")
    ] = 0.0
    container2 = _container(
        exec_exit_code=0, host_port=34567, boot_id="boot-after-restart"
    )
    container2.id = container.id
    container2.short_id = container.short_id
    await m._ensure_appmirrord_alive(container2)

    assert (34567, "test-appmirrord-alive") not in mod._session_tokens, (
        "boot_id 变化说明这个 host_port 下的 appmirrord 重启过，应该清空对应缓存"
    )
    assert (
        mod._session_tokens.get((99999, "other-user-other-container"))
        == "unrelated-token"
    ), "另一个 host_port 下的缓存不应该被这次清理波及"
    assert not persisted.exists(), "进程内缓存为空时也必须清掉磁盘上的旧 session token"
    assert unrelated_persisted.read_text() == "unrelated-token", (
        "另一个 host_port 的磁盘分区不应被扫描或清理"
    )


@pytest.mark.asyncio
async def test_alive_check_delegates_failed_probe_to_self_heal() -> None:
    """探活失败只委托 _ensure_appmirrord；重启与 token 失效由后者原子完成，
    这里不能在返回后重复失效并误删恢复期间新登记的 token。"""
    m = _mixin()
    heals = _spy_ensure_appmirrord(m)
    container = _container(exec_exit_code=1, host_port=34567)

    await m._ensure_appmirrord_alive(container)

    assert heals == [(container, "default")]


@pytest.mark.asyncio
async def test_ensure_appmirrord_alive_noop_for_non_default_sandbox_type() -> None:
    m = _mixin()
    heals = _spy_ensure_appmirrord(m)
    container = _container(exec_exit_code=0)
    await m._ensure_appmirrord_alive(container, "skill-xyz")
    assert container.calls == []
    assert heals == []
