"""browserd 端口文件时效与快路径 self-heal 的针对性测试（issue #1269/#1270/#1271）。

重点守：① read_browserd_host_port 优先读用户键——持久容器重建后只有用户键保证
指向新端口，老会话的会话键文件会指向旧端口（#1269）；② 无 user_id 时会话键兜底
不回退；③ 缓存命中快路径的 _ensure_browserd_alive：探测失败触发幂等的
_ensure_browserd（#1270 存量沙盒补注入 / #1271 OOM self-heal），探测结果带 TTL
缓存避免每个请求都 exec。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_browserd import (
    BROWSERD_PORT,
    BrowserdDormant,
    DockerBrowserdMixin,
    _browserd_token_memo,
    browserd_container_names,
    forget_browserd_token,
    resolve_browserd_endpoint,
)

# ----------------------------------------------------------------------
# issue #1269：端口文件读取优先级
# ----------------------------------------------------------------------


def _mixin(**config: Any) -> DockerBrowserdMixin:
    m = DockerBrowserdMixin()
    m._config = SimpleNamespace(**config)
    m._session_id = "test-alive"
    m.CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-alive"
    return m


def _container(exec_exit_code: int | Exception = 0, host_port: int = 34567) -> Any:
    """带调用计数的假容器；exec_exit_code 传异常时 exec_run 直接抛。

    attrs 里带 9223 的宿主端口映射，exec_run 对 `cat <token路径>` 返回非空 token，
    供 resolve_browserd_endpoint 推导端点用。
    """
    calls: list[dict[str, Any]] = []

    def exec_run(**kwargs: Any) -> Any:
        calls.append(kwargs)
        if isinstance(exec_exit_code, Exception):
            raise exec_exit_code
        cmd = kwargs.get("cmd") or []
        if isinstance(cmd, list) and cmd[:1] == ["cat"]:
            return SimpleNamespace(exit_code=0, output=b"test-browserd-token")
        return SimpleNamespace(exit_code=exec_exit_code, output=b"")

    def reload() -> None:
        pass

    return SimpleNamespace(
        id="cid-alive-1",
        short_id="cid-alive-1",
        exec_run=exec_run,
        reload=reload,
        attrs={
            "NetworkSettings": {
                "Ports": {f"{BROWSERD_PORT}/tcp": [{"HostPort": str(host_port)}]}
            }
        },
        calls=calls,
    )


def _spy_ensure_browserd(m: DockerBrowserdMixin) -> list[Any]:
    """替换 _ensure_browserd 为记录调用的桩，返回调用列表。"""
    heals: list[Any] = []

    async def fake_ensure(container: Any, sandbox_type: str = "default") -> None:
        heals.append((container, sandbox_type))

    m._ensure_browserd = fake_ensure  # type: ignore[method-assign]
    return heals


@pytest.mark.asyncio
async def test_alive_check_skips_heal_when_browserd_healthy() -> None:
    m = _mixin()
    heals = _spy_ensure_browserd(m)
    container = _container(exec_exit_code=0)
    await m._ensure_browserd_alive(container)
    assert len(container.calls) == 1  # 只有一次探活 exec，没有别的副作用
    assert container.calls[0]["workdir"] == m.CONTAINER_SESSION_DIR
    assert heals == []  # 存活：不触发重注入


@pytest.mark.asyncio
async def test_alive_check_heals_when_probe_fails() -> None:
    """#1271：browserd 被 OOM 杀掉（health 探测非零）→ 触发一次 _ensure_browserd。
    #1270 同机制：存量沙盒从未注入过 browserd，探测同样失败。"""
    m = _mixin()
    heals = _spy_ensure_browserd(m)
    container = _container(exec_exit_code=1)
    await m._ensure_browserd_alive(container)
    assert heals == [(container, "default")]


@pytest.mark.asyncio
async def test_alive_check_heals_when_exec_raises() -> None:
    m = _mixin()
    heals = _spy_ensure_browserd(m)
    container = _container(exec_exit_code=RuntimeError("docker 抖动"))
    await m._ensure_browserd_alive(container)
    assert heals == [(container, "default")]


@pytest.mark.asyncio
async def test_alive_check_result_cached_within_ttl() -> None:
    """TTL 内重复调用不再 exec 探测（快路径每个请求都会走，必须省掉重复开销）。"""
    m = _mixin()
    _spy_ensure_browserd(m)
    container = _container(exec_exit_code=0)
    await m._ensure_browserd_alive(container)
    calls_after_first = len(container.calls)
    await m._ensure_browserd_alive(container)
    assert len(container.calls) == calls_after_first


@pytest.mark.asyncio
async def test_alive_check_force_bypasses_ttl_cache_and_forgets_token() -> None:
    """浏览器自愈的 force=True 要绕开 60 秒存活探测 TTL 重新探活，并忘掉记住的
    token——调用方已经实测到 browserd 拒绝了当前 token，TTL 内继续用同一个坏值
    重试没有意义。force=False（默认）维持 TTL 命中不重复探测。"""
    m = _mixin()
    _spy_ensure_browserd(m)
    container = _container(exec_exit_code=0)
    _browserd_token_memo[container.id] = "stale-token"
    await m._ensure_browserd_alive(container)
    calls_after_first = len(container.calls)
    await m._ensure_browserd_alive(container)
    assert len(container.calls) == calls_after_first
    assert _browserd_token_memo.get(container.id) == "stale-token"  # 普通路径不动记忆
    await m._ensure_browserd_alive(container, force=True)
    assert len(container.calls) > calls_after_first
    assert container.id not in _browserd_token_memo


@pytest.mark.asyncio
async def test_alive_check_failure_also_cached_within_ttl() -> None:
    """修复失败同样记 TTL：browserd 二进制缺失等场景不应每个请求都重试注入。"""
    m = _mixin()
    heals = _spy_ensure_browserd(m)
    container = _container(exec_exit_code=1)
    await m._ensure_browserd_alive(container)
    await m._ensure_browserd_alive(container)
    assert len(container.calls) == 1
    assert len(heals) == 1


@pytest.mark.asyncio
async def test_persistent_cache_hit_runs_alive_check(tmp_path: Any) -> None:
    """缓存命中时先对账 appmirrord 身份，再刷新可能解析环境的 browserd。"""
    from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxConfig

    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-alive-fastpath",
        config=SandboxConfig(image="blade-sandbox:default"),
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

    async def fake_browser_alive(
        container: Any, sandbox_type: str = "default", *, force: bool = False
    ) -> None:
        checked.append(("browserd", container, sandbox_type, force))

    async def fake_app_alive(
        container: Any, sandbox_type: str = "default", *, force: bool = False
    ) -> None:
        checked.append(("appmirrord", container, sandbox_type, force))

    provider._is_healthy = fake_is_healthy  # type: ignore[method-assign]
    provider._ensure_browserd_alive = fake_browser_alive  # type: ignore[method-assign]
    provider._ensure_appmirrord_alive = fake_app_alive  # type: ignore[method-assign]

    result = await provider._ensure_persistent_container("default")
    assert result is cached
    assert checked == [
        ("appmirrord", cached, "default", False),
        ("browserd", cached, "default", False),
    ]


@pytest.mark.asyncio
async def test_ensure_browserd_noop_for_non_default_sandbox_type() -> None:
    """非 default 沙盒类型（skill 专用容器）里不跑 browserd——代理推导端点时也只按
    default 容器名找，两边一致。"""
    m = _mixin()
    resolved: list[Any] = []

    def fake_resolve() -> None:
        resolved.append(True)
        return None

    m._resolve_browserd_binary = fake_resolve  # type: ignore[method-assign]
    container = _container(exec_exit_code=0)
    await m._ensure_browserd(container, "skill-xyz")
    assert resolved == []  # 非 default：整体空操作，连二进制都不去找

    # alive 快路径同样对非 default 空操作（不探测）
    container2 = _container(exec_exit_code=1)
    await m._ensure_browserd_alive(container2, "skill-xyz")
    assert container2.calls == []


# ---------------- 端点按需推导（不落盘）----------------


class _FakeDocker:
    """按名字取容器的假 docker client；找不到抛 NotFound（跟 docker SDK 同名类）。"""

    def __init__(self, containers: dict[str, Any]) -> None:
        self._by_name = containers
        self.gets: list[str] = []

        class NotFound(Exception):
            pass

        self._not_found = NotFound
        outer = self

        class _Containers:
            def get(self, name: str) -> Any:
                outer.gets.append(name)
                if name not in outer._by_name:
                    raise outer._not_found(name)
                return outer._by_name[name]

        self.containers = _Containers()


def _running(
    cid: str, host_port: int = 34567, token: str | None = "tok-1", status: str = "running", owner: str = "user-a"
) -> Any:
    calls: list[Any] = []

    def exec_run(**kwargs: Any) -> Any:
        calls.append(kwargs)
        if token is None:
            return SimpleNamespace(exit_code=1, output=b"")
        return SimpleNamespace(exit_code=0, output=token.encode())

    return SimpleNamespace(
        id=cid,
        short_id=cid,
        status=status,
        labels={"blade.user_id": owner},
        exec_run=exec_run,
        attrs={"NetworkSettings": {"Ports": {f"{BROWSERD_PORT}/tcp": [{"HostPort": str(host_port)}]}}},
        calls=calls,
    )


def test_container_names_prefer_user_persistent_then_session_temp() -> None:
    """有 user_id 时先找按用户命名的持久 default 容器（多会话共享一个 browserd），
    再退到按会话命名的临时容器；没有 user_id 只找临时容器。名字跟 provider 建
    容器时同一套规则，所以按名 get 即可，不用扫描列表。"""
    names = browserd_container_names("sess-1", "user-a")
    assert names[0].startswith("blade-user-user-a-default")
    assert names[1].startswith("blade-temp-") and names[1].endswith("-default")
    assert browserd_container_names("sess-1", None) == [names[1]]


def test_resolve_reads_port_from_mapping_and_memoizes_token_per_container() -> None:
    forget_browserd_token()
    names = browserd_container_names("sess-1", "user-a")
    container = _running("cid-1", host_port=45678)
    client = _FakeDocker({names[0]: container})
    ep = resolve_browserd_endpoint(client, "sess-1", "user-a")
    assert ep is not None and ep.host_port == 45678 and ep.token == "tok-1" and ep.container_id == "cid-1"
    assert len(container.calls) == 1
    # 同一个容器再解析：端口每次都从容器属性读，token 记住了不再 exec
    ep2 = resolve_browserd_endpoint(client, "sess-1", "user-a")
    assert ep2 == ep and len(container.calls) == 1
    # 容器换代：新 ID → 重新读 token，旧条目自然失效，不需要任何失效逻辑
    container2 = _running("cid-2", host_port=45690, token="tok-2")
    client2 = _FakeDocker({names[0]: container2})
    ep3 = resolve_browserd_endpoint(client2, "sess-1", "user-a")
    assert ep3 is not None and (ep3.host_port, ep3.token, ep3.container_id) == (45690, "tok-2", "cid-2")


def test_resolve_falls_back_to_session_temp_container_without_user_container() -> None:
    forget_browserd_token()
    names = browserd_container_names("sess-1", "user-a")
    client = _FakeDocker({names[1]: _running("cid-temp", host_port=40001)})
    ep = resolve_browserd_endpoint(client, "sess-1", "user-a")
    assert ep is not None and ep.host_port == 40001
    assert client.gets == names  # 先试用户键，NotFound 后再试会话键


def test_resolve_reports_stopped_container_as_dormant_and_missing_as_not_ready() -> None:
    """休眠不再靠标记文件：容器存在但没在跑（空闲回收 stop 了它）就是休眠；
    根本没有容器是未就绪（返回 None → 503）。"""
    forget_browserd_token()
    names = browserd_container_names("sess-1", "user-a")
    with pytest.raises(BrowserdDormant):
        resolve_browserd_endpoint(_FakeDocker({names[0]: _running("cid-1", status="exited")}), "sess-1", "user-a")
    assert resolve_browserd_endpoint(_FakeDocker({}), "sess-1", "user-a") is None


def test_resolve_without_token_yet_returns_endpoint_with_none_token_and_retries_later() -> None:
    """browserd 刚启动、token 文件还没写出来：端点照样返回（端口已知），token 为
    None 不记忆，下次解析再读。"""
    forget_browserd_token()
    names = browserd_container_names("sess-1", "user-a")
    container = _running("cid-1", token=None)
    client = _FakeDocker({names[0]: container})
    ep = resolve_browserd_endpoint(client, "sess-1", "user-a")
    assert ep is not None and ep.token is None
    resolve_browserd_endpoint(client, "sess-1", "user-a")
    assert len(container.calls) == 2  # 没记住 None，再读了一次


def test_resolve_treats_missing_port_mapping_as_not_ready() -> None:
    forget_browserd_token()
    names = browserd_container_names("sess-1", "user-a")
    container = _running("cid-1")
    container.attrs = {"NetworkSettings": {"Ports": {}}}
    assert resolve_browserd_endpoint(_FakeDocker({names[0]: container}), "sess-1", "user-a") is None


def test_resolver_rejects_container_owned_by_another_user() -> None:
    # 名字撞了（另一个 user_id 清洗后同名）但属主标签不是本用户 → 视为不存在，
    # 不能把别人的浏览器端口和 token 交出去。
    names = browserd_container_names("sess-1", "user-a")
    stranger = _running("cid-other", owner="user-b")
    assert resolve_browserd_endpoint(_FakeDocker({names[0]: stranger}), "sess-1", "user-a") is None
    assert stranger.calls == []
    # 没有 user_id 的会话级临时容器标签为空，仍可用
    temp = _FakeDocker({names[1]: _running("cid-temp", owner="")})
    assert resolve_browserd_endpoint(temp, "sess-1", "user-a") is not None
