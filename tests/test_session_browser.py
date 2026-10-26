"""沙盒浏览器镜像后端代理（WP2b）的针对性测试。

重点守：① 端点从容器推导后 _browserd_base 的 503/410/token 头行为；② 代理自愈路径。
真实帧流/注入在 130.22 沙盒镜像端到端验证，不在单测覆盖。
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest


from blade_agent.host.sandbox._docker_browserd import (
    BrowserdDormant,
    BrowserdEndpoint,
)


@pytest.fixture(autouse=True)
def _offline_customization(monkeypatch):
    from blade_agent.server import deps
    monkeypatch.setattr(deps, "get_customization_source", lambda: SimpleNamespace(values=lambda: {}))


def _stub_resolver(monkeypatch, outcome):
    """替换 BSS provider 的浏览器状态查询，并短路会话归属检查。"""
    import blade_agent.server.routes.session_browser as mod

    class Provider:
        _sandbox_user_id = "oauth-user-1"
        runner_route = {"grpcEndpoint": "127.0.0.1:9090", "serviceToken": "service-secret"}

        async def resolve_browserd_endpoint(self):
            if isinstance(outcome, type) and issubclass(outcome, Exception):
                raise outcome()
            return outcome

        async def disconnect(self):
            pass

    class Engine:
        def _sandbox_subject_for_user(self, user_id):
            assert user_id == "user-1"
            return "oauth-user-1"

        def _build_sandbox_service_provider(self, user_id, *, session_id):
            assert (user_id, session_id) == ("user-1", "sid-1")
            return Provider()

    monkeypatch.setattr(mod, "_get_owned_session", lambda engine, sid, uid: object())
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", "service-secret")
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_PANEL_URL", "http://bss.test:9092")
    return mod, Engine()


@pytest.mark.asyncio
async def test_slow_mirror_placement_does_not_block_the_event_loop(monkeypatch):
    import threading

    started = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()
    endpoint = BrowserdEndpoint(container_id="owned", host_port=9223, token="browser-token")
    mod, engine = _stub_resolver(monkeypatch, endpoint)

    original = engine._build_sandbox_service_provider

    def build(*args, **kwargs):
        loop.call_soon_threadsafe(started.set)
        assert release.wait(1), "placement lookup blocked other coroutines"
        return original(*args, **kwargs)

    monkeypatch.setattr(engine, "_build_sandbox_service_provider", build)
    request = asyncio.create_task(mod._browserd_base(engine, "sid-1", "user-1"))
    try:
        await asyncio.wait_for(started.wait(), 2)
        # This callback must run while the synchronous placement lookup waits.
        await asyncio.sleep(0)
        release.set()
        base, headers = await request
        assert base.startswith("http://bss.test:")
        assert headers["X-Browserd-Token"] == "browser-token"
    finally:
        release.set()
        await asyncio.gather(request, return_exceptions=True)


def test_browserd_base_not_ready_returns_503(monkeypatch) -> None:
    """没有容器 / 端口还没映射（沙盒未就绪）时走探测错误，不抛 HTTPException。"""
    from blade_agent.server.routes.session_browser import ProbeError, _browserd_base

    mod, engine = _stub_resolver(monkeypatch, None)
    with pytest.raises(ProbeError) as caught:
        asyncio.run(_browserd_base(engine, "sid-1", "user-1"))
    assert caught.value.status_code == 503
    del mod


def test_browserd_base_reports_stopped_container_as_dormant(monkeypatch) -> None:
    """空闲回收把持久容器 stop 了：推导时容器存在但没在跑 → 410 休眠，不能继续
    代理到旧端口制造 502。休眠不再靠任何标记文件。"""
    from blade_agent.server.routes.session_browser import ProbeError, _browserd_base

    _, engine = _stub_resolver(monkeypatch, BrowserdDormant)
    with pytest.raises(ProbeError) as caught:
        asyncio.run(_browserd_base(engine, "sid-1", "user-1"))
    assert caught.value.status_code == 410
    assert caught.value.detail == "浏览器已休眠"


def test_probe_error_response_is_not_cacheable() -> None:
    """休眠 410 是瞬时状态，浏览器不能在恢复后继续从磁盘缓存复用它。"""
    from blade_agent.server.routes.session_browser import ProbeError

    response = ProbeError(410, "浏览器已休眠").to_response()

    assert response.headers["cache-control"] == "no-store"


def test_browserd_base_reports_docker_failure_as_503(monkeypatch) -> None:
    """docker daemon 连不上 / 查询抛异常：按未就绪 503 报，不进 Sentry 也不 500。"""
    from blade_agent.server.routes.session_browser import ProbeError, _browserd_base

    _, engine = _stub_resolver(monkeypatch, RuntimeError)
    with pytest.raises(ProbeError) as caught:
        asyncio.run(_browserd_base(engine, "sid-1", "user-1"))
    assert caught.value.status_code == 503


@pytest.mark.asyncio
async def test_manual_control_op_forwards_controller_to_browserd() -> None:
    """复现 Codex review 抓到的真实 bug：browserd 的接管状态按 controller 存
    集合而不是布尔值（同一会话可能同时开着两个浏览器窗口都点了接管），这层
    代理如果漏转发 controller 查询参数，所有请求在 browserd 侧都会退化成
    同一个匿名 controller，等价于又退回布尔值语义——一个窗口退出接管会把
    另一个窗口也顶掉。"""
    import blade_agent.server.routes.session_browser as mod

    captured: dict[str, object] = {}

    async def fake_proxy_browser(session_id, user_id, method, path, request=None):
        del user_id, request
        captured["session_id"] = session_id
        captured["method"] = method
        captured["path"] = path
        return object()

    original = mod._proxy_browser
    mod._proxy_browser = fake_proxy_browser
    try:
        await mod.manual_control_op(
            "sess-a", "start", controller="ctrl-window-1", user_id="user-1",
        )
    finally:
        mod._proxy_browser = original

    assert captured["method"] == "POST"
    assert captured["path"] == "/manual-control/start?session=sess-a&controller=ctrl-window-1"


@pytest.mark.asyncio
async def test_manual_control_op_omits_controller_param_when_absent() -> None:
    """没传 controller 时不该拼出一个空的 &controller= 尾巴，browserd 那边
    自己会把空字符串归到匿名桶，不需要代理层特意拼一个空参数。"""
    import blade_agent.server.routes.session_browser as mod

    captured: dict[str, object] = {}

    async def fake_proxy_browser(session_id, user_id, method, path, request=None):
        del session_id, user_id, method, request
        captured["path"] = path
        return object()

    original = mod._proxy_browser
    mod._proxy_browser = fake_proxy_browser
    try:
        await mod.manual_control_op("sess-a", "stop", controller="", user_id="user-1")
    finally:
        mod._proxy_browser = original

    assert captured["path"] == "/manual-control/stop?session=sess-a"


@pytest.mark.asyncio
async def test_reaper_stops_idle_default_persistent_container_without_side_files(tmp_path) -> None:
    """空闲回收只 stop 容器，不再写任何休眠标记文件——休眠由代理从"容器存在但
    没在跑"推导（见 test_browserd_base_reports_stopped_container_as_dormant）。"""
    from blade_agent.host.sandbox._docker_reaper import _reap_containers

    class _Container:
        short_id = "dormant-container"
        status = "running"
        labels = {
            "blade.session_id": "session-1",
            "blade.sandbox_type": "default",
            "blade.persistent": "true",
            "blade.user_id": "test-reaper-user",
        }
        stopped: list[int] = []

        def reload(self) -> None:
            return None

        def stop(self, timeout: int) -> None:
            self.stopped.append(timeout)
            self.status = "exited"

    async def old_heartbeat(container, *, grace_period_sec: int) -> float:
        del container, grace_period_sec
        return 0.0

    container = _Container()
    await _reap_containers(
        [container],
        timeout_sec=1,
        grace_period_sec=0,
        read_last_active_func=old_heartbeat,
        on_reap=None, history_paths_for_user=lambda _user: [],
        port_lock_root=tmp_path,
    )
    assert container.stopped == [10] and container.status == "exited"


@pytest.mark.asyncio
async def test_wake_browser_heals_and_verifies_browserd(monkeypatch) -> None:
    """显式重连复用强制自愈，并在 204 前确认 browserd 真实可达。"""
    from types import SimpleNamespace

    import blade_agent.server.routes.session_browser as mod

    calls: list[object] = []

    class _Engine:
        def get_session(self, session_id):
            del session_id
            return SimpleNamespace(user_id="user-1")

    async def fake_heal(session_id, user_id):
        calls.append(("heal", session_id, user_id))
        return mod._HealOutcome(healed=True, timed_out=False)

    async def fake_base(engine, session_id, user_id):
        calls.append(("base", engine, session_id, user_id))
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "fresh"}

    async def fake_passthrough(method, url, request, headers):
        calls.append(("health", method, url, request, headers))
        return mod.Response(status_code=200)

    engine = _Engine()
    monkeypatch.setattr(mod, "get_engine", lambda: engine)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_heal)
    monkeypatch.setattr(mod, "_browserd_base", fake_base)
    monkeypatch.setattr(mod, "_passthrough", fake_passthrough)

    response = await mod.wake_browser("sess-a", user_id="user-1")

    assert response.status_code == 204
    assert calls == [
        ("heal", "sess-a", "user-1"),
        ("base", engine, "sess-a", "user-1"),
        (
            "health",
            "GET",
            "http://127.0.0.1:1234/health",
            None,
            {"X-Browserd-Token": "fresh"},
        ),
    ]


@pytest.mark.asyncio
async def test_wake_browser_returns_503_when_heal_fails(monkeypatch) -> None:
    """恢复失败不能伪装成 204，让前端继续撞同一个 410。"""
    from types import SimpleNamespace

    import blade_agent.server.routes.session_browser as mod

    class _Engine:
        def get_session(self, session_id):
            del session_id
            return SimpleNamespace(user_id="user-1")

    async def fake_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=False, timed_out=False)

    monkeypatch.setattr(mod, "get_engine", lambda: _Engine())
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_heal)

    response = await mod.wake_browser("sess-a", user_id="user-1")

    assert response.status_code == 503
    assert b"\xe6\xb5\x8f\xe8\xa7\x88\xe5\x99\xa8\xe6\x9c\xaa\xe8\x83\xbd\xe6\x81\xa2\xe5\xa4\x8d" in response.body


@pytest.mark.asyncio
async def test_wake_browser_returns_503_while_heal_is_still_running(monkeypatch) -> None:
    import blade_agent.server.routes.session_browser as mod

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_get_owned_session", lambda *_args: object())

    async def fake_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=False, timed_out=True)

    monkeypatch.setattr(mod, "_self_heal_browserd", fake_heal)

    response = await mod.wake_browser("sess-a", user_id="user-1")

    assert response.status_code == 503
    assert b"\xe6\xad\xa3\xe5\x9c\xa8\xe6\x81\xa2\xe5\xa4\x8d" in response.body


@pytest.mark.asyncio
async def test_wake_browser_returns_503_when_browserd_is_still_dormant(monkeypatch) -> None:
    import blade_agent.server.routes.session_browser as mod

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_get_owned_session", lambda *_args: object())

    async def fake_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=True, timed_out=False)

    async def fake_base(engine, session_id, user_id):
        del engine, session_id, user_id
        raise mod.ProbeError(410, "浏览器已休眠")

    monkeypatch.setattr(mod, "_self_heal_browserd", fake_heal)
    monkeypatch.setattr(mod, "_browserd_base", fake_base)

    response = await mod.wake_browser("sess-a", user_id="user-1")

    assert response.status_code == 503
    assert b"\xe4\xbb\x8d\xe6\x9c\xaa\xe5\xb0\xb1\xe7\xbb\xaa" in response.body


@pytest.mark.asyncio
async def test_wake_browser_returns_503_when_browserd_health_fails(monkeypatch) -> None:
    import blade_agent.server.routes.session_browser as mod

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_get_owned_session", lambda *_args: object())

    async def fake_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=True, timed_out=False)

    async def fake_base(engine, session_id, user_id):
        del engine, session_id, user_id
        return "http://127.0.0.1:1234", {}

    async def fake_passthrough(method, url, request, headers):
        del method, url, request, headers
        return mod.Response(status_code=502)

    monkeypatch.setattr(mod, "_self_heal_browserd", fake_heal)
    monkeypatch.setattr(mod, "_browserd_base", fake_base)
    monkeypatch.setattr(mod, "_passthrough", fake_passthrough)

    response = await mod.wake_browser("sess-a", user_id="user-1")

    assert response.status_code == 503
    assert b"\xe6\x9c\x8d\xe5\x8a\xa1\xe5\xb0\x9a\xe6\x9c\xaa\xe5\xb0\xb1\xe7\xbb\xaa" in response.body


@pytest.mark.asyncio
async def test_wake_browser_rejects_non_owner() -> None:
    """唤醒接口同样要过会话归属校验，不能被别的用户拿会话号触发。"""
    from types import SimpleNamespace

    from fastapi import HTTPException

    import blade_agent.server.routes.session_browser as mod

    class _Engine:
        def get_session(self, session_id):
            del session_id
            return SimpleNamespace(user_id="owner")

    original_get_engine = mod.get_engine
    mod.get_engine = lambda: _Engine()
    try:
        with pytest.raises(HTTPException) as caught:
            await mod.wake_browser("sess-a", user_id="someone-else")
    finally:
        mod.get_engine = original_get_engine

    assert caught.value.status_code == 403


def test_session_q_escapes_special_chars() -> None:
    """会话号进 browserd query 前必须整体转义（含 / 与 &）。"""
    from blade_agent.server.routes.session_browser import _session_q

    assert _session_q("2026-0715-abc") == "session=2026-0715-abc"
    assert _session_q("s p/ace&x") == "session=s%20p%2Face%26x"


def test_strip_session_param_removes_client_supplied_session() -> None:
    """客户端在 WS query 里塞的 session= 必须被丢弃：browserd 只认第一个
    session= 值，留着不删的话会盖过服务端稍后拼接的可信 session_q，
    等价于绕过 WS 路由自己拼 query 强制的同用户跨会话隔离。"""
    from blade_agent.server.routes.session_browser import _strip_session_param

    assert _strip_session_param("session=other-session-id&q=80") == "q=80"
    assert _strip_session_param("q=80&session=other-session-id") == "q=80"
    assert _strip_session_param("session=x") == ""


def test_strip_session_param_keeps_other_params_untouched() -> None:
    """非 session 参数（画质/设备档等）原样保留，不受影响。"""
    from blade_agent.server.routes.session_browser import _strip_session_param

    assert _strip_session_param("q=80&auto=1") == "q=80&auto=1"
    assert _strip_session_param("") == ""


def test_strip_session_param_drops_token() -> None:
    """token= 是前端 getAuthedUrl 拼给服务端鉴权用的，鉴权中间件早于这个函数
    消费完，绝不能原样转发进沙盒里的 browserd——否则项目代码能截获一份
    可重放的用户凭据（Codex review 在同一个 PR 里发现的真实安全问题，
    代理处理 query 参数时也需遵守这一边界）。"""
    from blade_agent.server.routes.session_browser import _strip_session_param

    assert _strip_session_param("token=secret-user-token&q=80") == "q=80"
    assert _strip_session_param("q=80&token=secret-user-token") == "q=80"
    assert (
        _strip_session_param("session=x&token=secret-user-token&q=80") == "q=80"
    )


def test_browserd_base_attaches_token_header(monkeypatch) -> None:
    """推导出 token 时 _browserd_base 返回 X-Browserd-Token 头；browserd 刚启动
    token 还没写出来（None）时不带头（browserd 会拒，代理如实透传其 403，随后
    走自愈路径重读）。"""
    from blade_agent.server.routes.session_browser import _browserd_base

    _, engine = _stub_resolver(monkeypatch, BrowserdEndpoint("cid-1", 49155, None))
    base, headers = asyncio.run(_browserd_base(engine, "sid-1", "user-1"))
    assert base.endswith("/api/mirror/browser/oauth-user-1")
    assert headers["Authorization"] == "Bearer service-secret"
    assert "X-Browserd-Token" not in headers
    assert headers["X-Blade-Browser-Home"] == "reset"
    _, engine = _stub_resolver(monkeypatch, BrowserdEndpoint("cid-1", 49155, "sekret"))
    _, headers = asyncio.run(_browserd_base(engine, "sid-1", "user-1"))
    assert headers["X-Browserd-Token"] == "sekret"


@pytest.mark.asyncio
async def test_browserd_base_uses_bss_provider_when_enabled(monkeypatch) -> None:
    import blade_agent.server.routes.session_browser as mod

    monkeypatch.setattr(mod, "_get_owned_session", lambda engine, sid, uid: object())
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", "service-secret")
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "127.0.0.1:9090")
    calls = []

    class Provider:
        _sandbox_user_id = "oauth-user-1"
        runner_route = {"grpcEndpoint": "127.0.0.1:9090", "serviceToken": "service-secret"}

        async def resolve_browserd_endpoint(self):
            calls.append("resolve")
            return BrowserdEndpoint("bss-cid", 49200, "token")

        async def disconnect(self):
            calls.append("disconnect")

    class Engine:
        _config = SimpleNamespace()

        def _sandbox_subject_for_user(self, user_id):
            assert user_id == "user-1"
            return "oauth-user-1"

        def _build_sandbox_service_provider(self, user_id, *, session_id):
            assert (user_id, session_id) == ("user-1", "sid-1")
            return Provider()

    base, headers = await mod._browserd_base(Engine(), "sid-1", "user-1")
    assert base.endswith("/api/mirror/browser/oauth-user-1")
    assert headers == {
        "X-Browserd-Token": "token",
        "Authorization": "Bearer service-secret",
        "X-Blade-Browser-Home": "reset",
    }
    assert calls == ["resolve", "disconnect"]
@pytest.mark.asyncio
async def test_proxy_browser_self_heals_on_token_rejected(monkeypatch) -> None:
    """browserd 拒绝当前 token（401/403，宿主侧文件与 browserd 进程内存不同步）
    时自愈一次再重试，而不是直接把错误透传给前端——前端探测逻辑把 401/403
    当成"这个会话没有浏览器"直接藏标签，不会重试，用户看到的就是标签消失。"""
    import blade_agent.server.routes.session_browser as mod

    calls: list[str] = []

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "maybe-stale"}

    async def fake_passthrough(method, url, request, headers):
        del method, url, request, headers
        calls.append("passthrough")
        if len(calls) == 1:
            return mod.Response(content=b"", status_code=403)
        return mod.Response(content=b"{}", status_code=200)

    async def fake_self_heal(session_id, user_id):
        calls.append("self-heal")
        assert session_id == "sess-a"
        assert user_id == "user-1"
        return mod._HealOutcome(healed=True, timed_out=False)

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_passthrough", fake_passthrough)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)

    response = await mod._proxy_browser("sess-a", "user-1", "GET", "/health")

    assert response.status_code == 200
    assert calls == ["passthrough", "self-heal", "passthrough"]


@pytest.mark.asyncio
async def test_proxy_browser_returns_original_error_when_self_heal_fails(monkeypatch) -> None:
    """自愈本身失败（比如 docker 层不可用）不该再多打一次注定失败的请求——
    原样把第一次的错误响应还给前端，不掩盖真实状态。"""
    import blade_agent.server.routes.session_browser as mod

    passthrough_calls = 0

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "stale"}

    async def fake_passthrough(method, url, request, headers):
        del method, url, request, headers
        nonlocal passthrough_calls
        passthrough_calls += 1
        return mod.Response(content=b"", status_code=403)

    async def fake_self_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=False, timed_out=False)

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_passthrough", fake_passthrough)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)

    response = await mod._proxy_browser("sess-a", "user-1", "GET", "/health")

    assert response.status_code == 403
    assert passthrough_calls == 1


@pytest.mark.asyncio
async def test_proxy_browser_returns_retryable_status_when_self_heal_times_out(
    monkeypatch,
) -> None:
    """复现 Codex review 抓到的真实问题：browserd 二进制变化且旧进程正在录屏时
    自愈可能超过 15 秒的等待窗口，但后台修复并没有失败、仍在跑，之后很可能
    真的自愈成功。如果这里跟"自愈真失败"一样把原始 401/403 透传给前端，
    前端（browser-probe.ts 的 browserHealthShowsTab/browserHealthRetryable）
    对 401/403 既不保留浏览器标签也不会重试，标签直接消失，即使后台几十秒后
    真的自愈成功了也不会自动恢复——必须换成 502/503 这类前端认为"可重试"的
    状态码，不能原样透传超时前的错误。"""
    import blade_agent.server.routes.session_browser as mod

    passthrough_calls = 0

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "stale"}

    async def fake_passthrough(method, url, request, headers):
        del method, url, request, headers
        nonlocal passthrough_calls
        passthrough_calls += 1
        return mod.Response(content=b"", status_code=403)

    async def fake_self_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=False, timed_out=True)

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_passthrough", fake_passthrough)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)

    response = await mod._proxy_browser("sess-a", "user-1", "GET", "/health")

    assert response.status_code == 503, "超时但仍在自愈时应该返回可重试的 503，不是原始的 403"
    assert passthrough_calls == 1


@pytest.mark.asyncio
async def test_proxy_browser_heals_dormant_session_when_requested(monkeypatch) -> None:
    """复现 Codex review 抓到的真实问题：面板打开时 WS /stream 握手和 /tabs
    首次轮询几乎同时发起——WS 握手在 ProbeError(410) 时已经会自愈，但 REST
    响应通常比 Docker warmup 快得多，会先拿到原始 410；前端据此调用
    markBrowserDormant()，顺带取消 WS 的重连定时器，把 WS 那边刚触发、原本
    会成功的自愈直接掐死，用户还是只能手动点"重新连接"。/tabs 传
    heal_dormant=True 之后，_proxy_browser 应该在 410 时也主动触发同一套
    自愈，成功后用刷新出的端口重试原请求。"""
    import blade_agent.server.routes.session_browser as mod

    base_calls = 0
    passthrough_calls = 0

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        nonlocal base_calls
        base_calls += 1
        if base_calls == 1:
            raise mod.ProbeError(410, "浏览器已休眠")
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "fresh"}

    async def fake_passthrough(method, url, request, headers):
        del method, url, request, headers
        nonlocal passthrough_calls
        passthrough_calls += 1
        return mod.Response(content=b"[]", status_code=200)

    async def fake_self_heal(session_id, user_id):
        assert session_id == "sess-a"
        assert user_id == "user-1"
        return mod._HealOutcome(healed=True, timed_out=False)

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_passthrough", fake_passthrough)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)

    response = await mod._proxy_browser(
        "sess-a", "user-1", "GET", "/tabs", heal_dormant=True
    )

    assert response.status_code == 200
    assert base_calls == 2
    assert passthrough_calls == 1


@pytest.mark.asyncio
async def test_proxy_browser_does_not_heal_dormant_without_opt_in(monkeypatch) -> None:
    """反向确认：没传 heal_dormant（比如 /health、tab 操作类端点）时，410 照旧
    直接透传，不触发自愈——/health 按设计就该是不产生副作用的轻量探测。"""
    import blade_agent.server.routes.session_browser as mod

    self_heal_calls = 0

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        raise mod.ProbeError(410, "浏览器已休眠")

    async def fake_self_heal(session_id, user_id):
        del session_id, user_id
        nonlocal self_heal_calls
        self_heal_calls += 1
        return mod._HealOutcome(healed=True, timed_out=False)

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)

    response = await mod._proxy_browser("sess-a", "user-1", "GET", "/health")

    assert response.status_code == 410
    assert self_heal_calls == 0


@pytest.mark.asyncio
async def test_list_tabs_opts_into_dormant_healing() -> None:
    """/tabs 首次轮询要跟 WS /stream 握手同一套自愈——确认 list_tabs 确实传了
    heal_dormant=True，不是只在 _proxy_browser 里加了参数却没人使用。"""
    import blade_agent.server.routes.session_browser as mod

    captured: dict[str, object] = {}

    async def fake_proxy_browser(session_id, user_id, method, path, request=None, **kwargs):
        del request
        captured["session_id"] = session_id
        captured["user_id"] = user_id
        captured["method"] = method
        captured["path"] = path
        captured["kwargs"] = kwargs
        return object()

    original = mod._proxy_browser
    mod._proxy_browser = fake_proxy_browser
    try:
        await mod.list_tabs("sess-a", user_id="user-1")
    finally:
        mod._proxy_browser = original

    assert captured["method"] == "GET"
    assert captured["kwargs"] == {"heal_dormant": True}


def test_is_token_rejection_distinguishes_browserd_json_error_envelope() -> None:
    """browserd 的两种 401/403 表现完全不一样：token 中间件（auth.go）拒绝走
    标准库 http.Error，是纯文本；应用层业务拒绝（tabs.go::guardTab 的"该标签页
    归属其他会话"等）统一走 writeErr，是 `{"error": {"message": ...}}` 的 JSON
    信封。只有前者才是"token 跟进程内存不同步"，值得触发自愈重试——后者重试
    只会原样拿到同一个 403，误判会造成不必要的 Docker 开销和延迟（Codex review
    指出的真实场景：陈旧 UI 请求带着别的会话的 tab id 反复撞上跨会话拒绝）。"""
    import blade_agent.server.routes.session_browser as mod

    assert (
        mod._is_token_rejection(
            mod.Response(
                content=b'{"error":{"message":"\xe8\xaf\xa5\xe6\xa0\x87\xe7\xad\xbe\xe9\xa1\xb5\xe5\xbd\x92\xe5\xb1\x9e\xe5\x85\xb6\xe4\xbb\x96\xe4\xbc\x9a\xe8\xaf\x9d"}}',
                status_code=403,
            )
        )
        is False
    )
    assert mod._is_token_rejection(mod.Response(content=b"forbidden\n", status_code=403)) is True
    assert mod._is_token_rejection(mod.Response(content=b"", status_code=403)) is True
    assert mod._is_token_rejection(mod.Response(content=b'{"ok":false}', status_code=403)) is True


@pytest.mark.asyncio
async def test_proxy_browser_does_not_self_heal_on_application_level_rejection(
    monkeypatch,
) -> None:
    """陈旧的跨会话 tab 请求撞上 guardTab 的"该标签页归属其他会话"（JSON 信封）
    不该触发自愈——重试只会原样拿到同一个 403，白白多打一次强制 warmup。"""
    import blade_agent.server.routes.session_browser as mod

    passthrough_calls = 0
    self_heal_calls = 0

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "fine"}

    async def fake_passthrough(method, url, request, headers):
        del method, url, request, headers
        nonlocal passthrough_calls
        passthrough_calls += 1
        return mod.Response(
            content=b'{"error":{"message":"tab not owned by this session"}}',
            status_code=403,
        )

    async def fake_self_heal(session_id, user_id):
        del session_id, user_id
        nonlocal self_heal_calls
        self_heal_calls += 1
        return mod._HealOutcome(healed=True, timed_out=False)

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_passthrough", fake_passthrough)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)

    response = await mod._proxy_browser("sess-a", "user-1", "DELETE", "/tabs/other-session-tab")

    assert response.status_code == 403
    assert passthrough_calls == 1
    assert self_heal_calls == 0


@pytest.mark.asyncio
async def test_self_heal_browserd_forces_warmup(monkeypatch) -> None:
    """自愈复用 wake_browser 同一套 warmup_user_sandbox，但必须 force=True——
    普通调用会被 10 分钟 ready-cache 短路，刚拿到 401/403 就是"最近 warmup
    过也没用"的现成证据。"""
    import blade_agent.server.deps as deps
    import blade_agent.server.routes.session_browser as mod

    captured: dict[str, object] = {}

    class _Pool:
        def ensure_user_block(self, user_id):
            captured["ensure_user_block"] = user_id
            return ["binding-a"]

    class _Engine:
        async def warmup_user_sandbox(self, user_id, *, source, port_bindings=None, force=False):
            captured["user_id"] = user_id
            captured["source"] = source
            captured["port_bindings"] = port_bindings
            captured["force"] = force

    original_get_engine = mod.get_engine
    original_get_pool = deps.get_sandbox_port_pool
    mod.get_engine = lambda: _Engine()
    deps.get_sandbox_port_pool = lambda: _Pool()
    try:
        outcome = await mod._self_heal_browserd("sess-a", "user-1")
    finally:
        mod.get_engine = original_get_engine
        deps.get_sandbox_port_pool = original_get_pool

    assert outcome.healed is True
    assert outcome.timed_out is False
    assert captured["force"] is True
    assert captured["source"] == "browser:self-heal"
    assert captured["user_id"] == "user-1"


@pytest.mark.asyncio
async def test_self_heal_browserd_is_best_effort(monkeypatch) -> None:
    """自愈本身出错只返回 False，不往上抛——调用方据此决定不重试，原始错误
    正常返回，不阻断整个请求。"""
    import blade_agent.server.deps as deps
    import blade_agent.server.routes.session_browser as mod

    class _Engine:
        async def warmup_user_sandbox(self, *args, **kwargs):
            del args, kwargs
            raise RuntimeError("docker boom")

    def _raise_pool_error():
        raise RuntimeError("pool boom")

    original_get_engine = mod.get_engine
    original_get_pool = deps.get_sandbox_port_pool
    mod.get_engine = lambda: _Engine()
    deps.get_sandbox_port_pool = _raise_pool_error
    try:
        outcome = await mod._self_heal_browserd("sess-a", "user-1")
    finally:
        mod.get_engine = original_get_engine
        deps.get_sandbox_port_pool = original_get_pool

    assert outcome.healed is False
    assert outcome.timed_out is False


@pytest.mark.asyncio
async def test_self_heal_browserd_bounded_by_timeout(monkeypatch) -> None:
    """_start_browserd_process 在 browserd 二进制变化且旧进程正在录屏时最长会
    等旧进程自己退出 10 分钟（seq 1 3000 × sleep 0.2）——force=True 触发的
    warmup 可达这条路径，自愈调用方（REST /health、WS 握手/重连）不设上限的话，
    一次探测就可能被拖住 10 分钟，前端等不到能重试的错误（Codex review 指出的
    真实问题）。这里把超时阈值调到很短来确定性复现，不真的等 10 分钟；用
    asyncio.Event 模拟"卡住的 warmup"而不是长 sleep（AGENTS.md「Python 测试
    并行约定」明确禁止单测用长 sleep），并在 finally 里显式放行、等后台 Task
    真正跑完再让测试退出——self-heal 现在会用 shield + _background_heal_tasks
    强引用这个 Task，超时后不取消它，不显式放行的话它会一直挂到事件循环关闭
    才被回收，共享事件循环下可能泄漏进后续测试、让清理时机不确定（Codex
    review 指出的真实问题）。"""
    import blade_agent.server.deps as deps
    import blade_agent.server.routes.session_browser as mod

    release = asyncio.Event()

    class _Pool:
        def ensure_user_block(self, user_id):
            del user_id
            return []

    class _Engine:
        async def warmup_user_sandbox(self, *args, **kwargs):
            del args, kwargs
            await release.wait()

    original_get_engine = mod.get_engine
    original_get_pool = deps.get_sandbox_port_pool
    original_timeout = mod._SELF_HEAL_TIMEOUT_SECONDS
    mod.get_engine = lambda: _Engine()
    deps.get_sandbox_port_pool = lambda: _Pool()
    mod._SELF_HEAL_TIMEOUT_SECONDS = 0.05
    try:
        outcome = await mod._self_heal_browserd("sess-a", "user-1")
        assert outcome.healed is False
        assert outcome.timed_out is True
    finally:
        release.set()
        for _ in range(200):
            if not mod._background_heal_tasks:
                break
            await asyncio.sleep(0.01)
        mod.get_engine = original_get_engine
        deps.get_sandbox_port_pool = original_get_pool
        mod._SELF_HEAL_TIMEOUT_SECONDS = original_timeout


@pytest.mark.asyncio
async def test_self_heal_browserd_timeout_does_not_cancel_shared_warmup(
    monkeypatch,
) -> None:
    """warmup_user_sandbox 是 singleflight：自愈请求可能只是 await 到别的调用方
    已经在跑的共享 Task 上。之前直接 `wait_for(_heal())` 超时会把 cancel() 沿着
    await 链传导进这个共享 Task（asyncio 里 Task.cancel() 会连带 cancel 掉它正在
    等待的 _fut_waiter），连带打断其它正在等同一次 warmup 的调用方——Codex
    review 指出的真实问题。用 asyncio.shield 包一层后，自愈超时应该只影响自己
    这一路的等待，共享 Task 本身不受影响、继续跑完。"""
    del monkeypatch
    import blade_agent.server.deps as deps
    import blade_agent.server.routes.session_browser as mod

    class _Pool:
        def ensure_user_block(self, user_id):
            del user_id
            return []

    state = {"task": None, "shared_cancelled": False}
    shared_done = asyncio.Event()

    class _Engine:
        async def warmup_user_sandbox(self, *args, **kwargs):
            del args, kwargs
            if state["task"] is None:

                async def _run() -> None:
                    try:
                        await asyncio.sleep(0.2)
                        shared_done.set()
                    except asyncio.CancelledError:
                        state["shared_cancelled"] = True
                        raise

                state["task"] = asyncio.ensure_future(_run())
            await state["task"]

    original_get_engine = mod.get_engine
    original_get_pool = deps.get_sandbox_port_pool
    original_timeout = mod._SELF_HEAL_TIMEOUT_SECONDS
    mod.get_engine = lambda: _Engine()
    deps.get_sandbox_port_pool = lambda: _Pool()
    mod._SELF_HEAL_TIMEOUT_SECONDS = 0.05
    try:
        other_waiter = asyncio.ensure_future(
            mod.get_engine().warmup_user_sandbox(force=True)
        )
        await asyncio.sleep(0)
        outcome = await mod._self_heal_browserd("sess-a", "user-1")
        await asyncio.wait_for(shared_done.wait(), timeout=1)
        await other_waiter
    finally:
        mod.get_engine = original_get_engine
        deps.get_sandbox_port_pool = original_get_pool
        mod._SELF_HEAL_TIMEOUT_SECONDS = original_timeout

    assert outcome.healed is False
    assert outcome.timed_out is True
    assert state["shared_cancelled"] is False


@pytest.mark.asyncio
async def test_self_heal_browserd_retains_task_after_timeout_and_logs_late_failure(
    caplog,
) -> None:
    """复现 Codex review 抓到的真实问题：asyncio 对 Task 只持弱引用，shield
    只保证 wait_for 超时不会直接 cancel 后台任务，但如果超时后没有任何地方
    强引用它，函数一返回、局部变量失效，这个仍在跑的 Task 就可能被垃圾回收
    提前打断，跟没加 shield 之前没有本质区别；就算侥幸没被回收，它后续真正
    失败时异常也没人接住，只会在日志里留下一条 "Task exception was never
    retrieved"，看不出是哪次自愈请求的后续失败。这里验证：超时返回后任务
    仍然被 `_background_heal_tasks` 强引用着，真正跑完（这里是失败）之后会
    从集合里摘除、且失败会被记进日志，不会被静默吞掉。"""
    import blade_agent.server.deps as deps
    import blade_agent.server.routes.session_browser as mod

    class _Pool:
        def ensure_user_block(self, user_id):
            del user_id
            return []

    release = asyncio.Event()

    class _Engine:
        async def warmup_user_sandbox(self, *args, **kwargs):
            del args, kwargs
            await release.wait()
            raise RuntimeError("late docker failure")

    original_get_engine = mod.get_engine
    original_get_pool = deps.get_sandbox_port_pool
    original_timeout = mod._SELF_HEAL_TIMEOUT_SECONDS
    mod.get_engine = lambda: _Engine()
    deps.get_sandbox_port_pool = lambda: _Pool()
    mod._SELF_HEAL_TIMEOUT_SECONDS = 0.05
    try:
        with caplog.at_level("WARNING"):
            outcome = await mod._self_heal_browserd("sess-a", "user-1")
            assert outcome.healed is False
            assert outcome.timed_out is True
            assert len(mod._background_heal_tasks) == 1

            release.set()
            for _ in range(200):
                if not mod._background_heal_tasks:
                    break
                await asyncio.sleep(0.01)
            assert not mod._background_heal_tasks, "任务完成后应该从强引用集合里摘除"
        assert any(
            "自愈的后台 warmup 最终失败" in record.message for record in caplog.records
        ), "后台任务的延迟失败应该被记进日志，不能被静默吞掉"
    finally:
        mod.get_engine = original_get_engine
        deps.get_sandbox_port_pool = original_get_pool
        mod._SELF_HEAL_TIMEOUT_SECONDS = original_timeout


class _FakeBrowserWebSocket:
    """browser_stream 需要的最小 WebSocket 接口子集。"""

    def __init__(self, query: str = "") -> None:
        self.url = SimpleNamespace(query=query)
        self.accepted = False
        self.close_calls: list[tuple[int, str]] = []

    async def accept(self) -> None:
        self.accepted = True

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.close_calls.append((code, reason or ""))


class _FakeUpstream:
    """``async with websockets.connect(...)`` 的最小可用替身。"""

    def __init__(self, *, fail: BaseException | None = None) -> None:
        self._fail = fail

    async def __aenter__(self):
        if self._fail is not None:
            raise self._fail
        return self

    async def __aexit__(self, *exc_info) -> None:
        return None


@pytest.mark.asyncio
async def test_browser_stream_self_heals_dormant_session(monkeypatch) -> None:
    """握手阶段拿到 ProbeError(410 已休眠) 时自愈一次再重连，而不是直接把
    握手拒掉——访问日志会把这次拒绝统一记成"403"，用户看到的是标签/画面
    消失，不知道其实只是容器被空闲回收了，等一次自愈 warmup 就能自己接上。"""
    import blade_agent.server.routes.session_browser as mod

    calls: list[str] = []
    base_calls = 0

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        nonlocal base_calls
        base_calls += 1
        if base_calls == 1:
            raise mod.ProbeError(410, "浏览器已休眠")
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "fresh"}

    async def fake_authenticate_request(websocket, allow_query_token=True):
        del websocket, allow_query_token
        return SimpleNamespace(user_id="user-1")

    async def fake_self_heal(session_id, user_id):
        calls.append("self-heal")
        assert session_id == "sess-a"
        assert user_id == "user-1"
        return mod._HealOutcome(healed=True, timed_out=False)

    async def fake_pump(client_ws, upstream_ws) -> None:
        del client_ws, upstream_ws
        calls.append("pump")

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "authenticate_request", fake_authenticate_request)
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)
    monkeypatch.setattr(mod, "pump_bidirectional", fake_pump)
    monkeypatch.setattr(mod.websockets, "connect", lambda *a, **k: _FakeUpstream())

    ws = _FakeBrowserWebSocket()
    await mod.browser_stream(ws, "sess-a")

    assert calls == ["self-heal", "pump"]
    assert ws.accepted is True
    assert ws.close_calls == []


@pytest.mark.asyncio
async def test_browser_stream_closes_with_original_reason_when_self_heal_fails(
    monkeypatch,
) -> None:
    """自愈失败就老实按原因拒绝握手，不假装能连上——不 accept()，直接
    close(1008, 原始 detail)。"""
    import blade_agent.server.routes.session_browser as mod

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        raise mod.ProbeError(410, "浏览器已休眠")

    async def fake_authenticate_request(websocket, allow_query_token=True):
        del websocket, allow_query_token
        return SimpleNamespace(user_id="user-1")

    async def fake_self_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=False, timed_out=False)

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "authenticate_request", fake_authenticate_request)
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)

    ws = _FakeBrowserWebSocket()
    await mod.browser_stream(ws, "sess-a")

    assert ws.accepted is False
    assert ws.close_calls == [(1008, "浏览器已休眠")]


@pytest.mark.asyncio
async def test_browser_stream_uses_retryable_close_code_when_self_heal_times_out(
    monkeypatch,
) -> None:
    """复现 Codex review 抓到的真实问题（两轮）：① 自愈超时不等于修复失败，
    后台仍在跑，但前端 BrowserMirror.tsx 的 WS 重连只有 8 次指数退避（约 55
    秒封顶）——browserd 二进制变化且旧进程正在录屏这条自愈可达的路径最长要
    等 10 分钟，远超前端的重连预算，跟"真失败"一样用 1008 关闭会让前端在
    修复真正完成前就用光重连次数、彻底放弃。② 第一轮的修复把 1013 放在
    accept() 之前调用，但 accept() 之前的 close() 只是拒绝 HTTP Upgrade，
    从没建立过真正的 WS 连接，浏览器收到的是通用异常关闭 1006 而不是 1013，
    前端 event.code===1013 的判断永远不会命中，第一轮的修复实际没生效。
    这里验证：确实先 accept() 了（真正建立 WS 连接），随后才用 1013 关闭。"""
    import blade_agent.server.routes.session_browser as mod

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        raise mod.ProbeError(410, "浏览器已休眠")

    async def fake_authenticate_request(websocket, allow_query_token=True):
        del websocket, allow_query_token
        return SimpleNamespace(user_id="user-1")

    async def fake_self_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=False, timed_out=True)

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "authenticate_request", fake_authenticate_request)
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)

    ws = _FakeBrowserWebSocket()
    await mod.browser_stream(ws, "sess-a")

    assert ws.accepted is True, "1013 必须在真正 accept() 之后关闭才能作为合法 WS 关闭码送达浏览器"
    assert ws.close_calls == [(1013, "浏览器 token 自愈进行中，请重试")]


@pytest.mark.asyncio
async def test_browser_stream_self_heals_after_upstream_connect_failure(
    monkeypatch,
) -> None:
    """握手判定阶段一切正常，但连去 browserd 那一步失败（token 被拒/进程刚
    重启还没监听）：客户端这端已经 accept() 过，不能像 REST 那样简单重试
    请求——用自愈后刷新的端口/token 在同一个已建立的客户端连接上重连一次，
    成功则前端感知不到发生过重连。"""
    import blade_agent.server.routes.session_browser as mod

    calls: list[str] = []
    connect_calls = 0

    def fake_connect(*_args, **_kwargs):
        nonlocal connect_calls
        connect_calls += 1
        if connect_calls == 1:
            return _FakeUpstream(fail=OSError("connection refused"))
        return _FakeUpstream()

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "maybe-stale"}

    async def fake_authenticate_request(websocket, allow_query_token=True):
        del websocket, allow_query_token
        return SimpleNamespace(user_id="user-1")

    async def fake_self_heal(session_id, user_id):
        calls.append("self-heal")
        assert session_id == "sess-a"
        assert user_id == "user-1"
        return mod._HealOutcome(healed=True, timed_out=False)

    async def fake_pump(client_ws, upstream_ws) -> None:
        del client_ws, upstream_ws
        calls.append("pump")

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "authenticate_request", fake_authenticate_request)
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)
    monkeypatch.setattr(mod, "pump_bidirectional", fake_pump)
    monkeypatch.setattr(mod.websockets, "connect", fake_connect)

    ws = _FakeBrowserWebSocket()
    await mod.browser_stream(ws, "sess-a")

    assert connect_calls == 2
    assert calls == ["self-heal", "pump"]
    assert ws.accepted is True
    assert ws.close_calls == []


@pytest.mark.asyncio
async def test_browser_stream_gives_up_after_failed_reconnect(monkeypatch) -> None:
    """自愈后重连仍然失败：走既有的 1011 兜底关闭，不无限重试。"""
    import blade_agent.server.routes.session_browser as mod

    def fake_connect(*_args, **_kwargs):
        return _FakeUpstream(fail=OSError("still refused"))

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "stale"}

    async def fake_authenticate_request(websocket, allow_query_token=True):
        del websocket, allow_query_token
        return SimpleNamespace(user_id="user-1")

    async def fake_self_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=True, timed_out=False)

    closed: list[tuple[int, str]] = []

    async def fake_safe_close(websocket, code, reason):
        del websocket
        closed.append((code, reason))

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "authenticate_request", fake_authenticate_request)
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)
    monkeypatch.setattr(mod.websockets, "connect", fake_connect)
    monkeypatch.setattr(mod, "safe_close_websocket", fake_safe_close)

    ws = _FakeBrowserWebSocket()
    await mod.browser_stream(ws, "sess-a")

    assert ws.accepted is True
    assert closed == [(1011, "browserd 连接失败")]


@pytest.mark.asyncio
async def test_browser_stream_uses_retryable_close_code_when_reconnect_heal_times_out(
    monkeypatch,
) -> None:
    """复现 Codex review 抓到的真实问题：升级握手已经 accept() 之后再连
    browserd 失败、自愈又超时（后台仍在跑，不是真失败）——这条路径此前跟
    "自愈真失败"一样落到 1011 兜底关闭，前端会用光有限的重连预算。改用
    1013，理由跟握手阶段那条同款分支一致。"""
    import blade_agent.server.routes.session_browser as mod

    def fake_connect(*_args, **_kwargs):
        return _FakeUpstream(fail=OSError("still refused"))

    async def fake_browserd_base(engine, session_id, user_id):
        del engine, session_id, user_id
        return "http://127.0.0.1:1234", {"X-Browserd-Token": "stale"}

    async def fake_authenticate_request(websocket, allow_query_token=True):
        del websocket, allow_query_token
        return SimpleNamespace(user_id="user-1")

    async def fake_self_heal(session_id, user_id):
        del session_id, user_id
        return mod._HealOutcome(healed=False, timed_out=True)

    closed: list[tuple[int, str]] = []

    async def fake_safe_close(websocket, code, reason):
        del websocket
        closed.append((code, reason))

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "authenticate_request", fake_authenticate_request)
    monkeypatch.setattr(mod, "_browserd_base", fake_browserd_base)
    monkeypatch.setattr(mod, "_self_heal_browserd", fake_self_heal)
    monkeypatch.setattr(mod.websockets, "connect", fake_connect)
    monkeypatch.setattr(mod, "safe_close_websocket", fake_safe_close)

    ws = _FakeBrowserWebSocket()
    await mod.browser_stream(ws, "sess-a")

    assert ws.accepted is True
    assert closed == [(1013, "浏览器 token 自愈进行中，请重试")]


@pytest.mark.asyncio
async def test_passthrough_returns_502_without_http_exception(monkeypatch) -> None:
    """连不上 browserd 时直接回 502 JSON，不 raise HTTPException。"""
    import httpx

    from blade_agent.server.routes.session_browser import _passthrough

    class _Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def request(self, *args, **kwargs):
            raise httpx.ConnectError("connection refused")

    monkeypatch.setattr(
        "blade_agent.server.routes.session_browser.httpx.AsyncClient",
        lambda **_kwargs: _Client(),
    )
    response = await _passthrough("GET", "http://127.0.0.1:9/health", None, {})
    assert response.status_code == 502
    assert "browserd 不可达" in response.body.decode()
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
async def test_passthrough_success_is_not_cacheable(monkeypatch) -> None:
    """browserd 已恢复后的 200 同样是实时状态，不能留下新的陈旧缓存。"""
    import httpx

    from blade_agent.server.routes.session_browser import _passthrough

    class _Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def request(self, *args, **kwargs):
            return httpx.Response(
                200,
                content=b'{"data":{"alive":true}}',
                headers={"Content-Type": "application/json"},
            )

    monkeypatch.setattr(
        "blade_agent.server.routes.session_browser.httpx.AsyncClient",
        lambda **_kwargs: _Client(),
    )

    response = await _passthrough("GET", "http://127.0.0.1:9/health", None, {})

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"


def test_browser_proxy_attaches_configured_home_payload(monkeypatch):
    import base64
    import json
    from blade_agent.server import deps
    from blade_agent.server.routes.session_browser import _browserd_base
    home = {"title": "数智·网信", "message": "等待页面渲染中...", "font_size": 48, "background": "#ffffff", "color": "#123456"}
    monkeypatch.setattr(deps, "get_customization_source", lambda: SimpleNamespace(values=lambda: {"browser_home": home}))
    _, engine = _stub_resolver(monkeypatch, BrowserdEndpoint("cid-1", 49155, "sekret"))
    _, headers = asyncio.run(_browserd_base(engine, "sid-1", "user-1"))
    assert headers["X-Browserd-Token"] == "sekret"
    assert json.loads(base64.b64decode(headers["X-Blade-Browser-Home"])) == home


@pytest.mark.asyncio
@pytest.mark.parametrize("closing", [False, True])
async def test_browser_mirror_keeps_provider_node_after_placement_moves(monkeypatch, closing):
    from blade_agent.host.sandbox import cluster_route
    from blade_agent.server.routes import sessions

    endpoint = BrowserdEndpoint(container_id="container-a", host_port=9223, token="browser-a")
    mod, engine = _stub_resolver(monkeypatch, endpoint)
    original = engine._build_sandbox_service_provider

    def build(*args, **kwargs):
        provider = original(*args, **kwargs)
        provider.runner_route = {"nodeId": "a", "grpcEndpoint": "a:19090",
                                 "panelEndpoint": "http://a:9092", "serviceToken": "token-a"}
        return provider

    def forbidden(*args):
        raise AssertionError("mirror must not query a newer placement")

    monkeypatch.setattr(engine, "_build_sandbox_service_provider", build)
    monkeypatch.setattr(cluster_route, "resolve_sandbox_route", forbidden)
    if not closing:
        base, headers = await mod._browserd_base(engine, "sid-1", "user-1")
        assert base == "http://a:9092/api/mirror/browser/oauth-user-1"
        assert headers["Authorization"] == "Bearer token-a"
        assert headers["X-Browserd-Token"] == "browser-a"
    else:
        import httpx

        requests = []

        def handle(request):
            requests.append(request)
            return httpx.Response(200, json={"data": [{"id": "tab-a"}]})

        monkeypatch.setattr(sessions, "get_engine", lambda: engine)
        monkeypatch.setattr(sessions, "internal_async_client",
                            lambda **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(handle)))
        await sessions._close_session_browser_tabs("sid-1", "user-1")
        assert [r.method for r in requests] == ["GET", "DELETE"]
        assert all(r.url.host == "a" and r.headers["Authorization"] == "Bearer token-a"
                   and r.headers["X-Browserd-Token"] == "browser-a" for r in requests)
