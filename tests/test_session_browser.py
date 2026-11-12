"""保留在 Python 的浏览器 wake、自愈和内部恢复入口回归。

公开 HTTP/WS 传输和可信参数边界见 Go session_browser_*_test.go。
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest


from blade_agent.host.sandbox.browser_state import (
    BrowserdDormant,
    BrowserdEndpoint,
)


@pytest.fixture(autouse=True)
def _offline_customization(monkeypatch):
    from blade_agent.server import deps, capabilities
    from blade_agent.server.routes import session_browser
    async def allowed(_engine, _user):
        return {"enabled": True, "source": "sandbox"}
    monkeypatch.setattr(session_browser, "_browser_capability", allowed)
    async def oauth_allowed(_user):
        return {"status": "known", "capabilities": ["browser.use"]}
    monkeypatch.setattr(capabilities, "get_user_capabilities", oauth_allowed)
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
async def test_node_owned_browser_uses_fixed_mirror_without_component_credentials(monkeypatch):
    mod, engine = _stub_resolver(monkeypatch, BrowserdEndpoint(container_id="unix"))
    base, headers = await mod._browserd_base(engine, "sid-1", "user-1")
    assert base == "http://bss.test:9092/api/mirror/browser/oauth-user-1"
    assert headers["Authorization"] == "Bearer service-secret"
    assert "X-Browserd-Token" not in headers


@pytest.mark.asyncio
async def test_slow_mirror_placement_does_not_block_the_event_loop(monkeypatch):
    import threading

    started = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()
    endpoint = BrowserdEndpoint(container_id="owned")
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
        assert "X-Browserd-Token" not in headers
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


def test_browserd_base_attaches_token_header(monkeypatch) -> None:
    """推导出 token 时 _browserd_base 返回 X-Browserd-Token 头；browserd 刚启动
    token 还没写出来（None）时不带头（browserd 会拒，代理如实透传其 403，随后
    走自愈路径重读）。"""
    from blade_agent.server.routes.session_browser import _browserd_base

    _, engine = _stub_resolver(monkeypatch, BrowserdEndpoint("cid-1"))
    base, headers = asyncio.run(_browserd_base(engine, "sid-1", "user-1"))
    assert base.endswith("/api/mirror/browser/oauth-user-1")
    assert headers["Authorization"] == "Bearer service-secret"
    assert "X-Browserd-Token" not in headers
    assert headers["X-Blade-Browser-Home"] == "reset"
    _, engine = _stub_resolver(monkeypatch, BrowserdEndpoint("cid-1"))
    _, headers = asyncio.run(_browserd_base(engine, "sid-1", "user-1"))
    assert "X-Browserd-Token" not in headers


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
            return BrowserdEndpoint("bss-cid")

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
        "Authorization": "Bearer service-secret",
        "X-Blade-Browser-Home": "reset",
    }
    assert calls == ["resolve", "disconnect"]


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
            "准备的后台 warmup 最终失败" in record.message for record in caplog.records
        ), "后台任务的延迟失败应该被记进日志，不能被静默吞掉"
    finally:
        mod.get_engine = original_get_engine
        deps.get_sandbox_port_pool = original_get_pool
        mod._SELF_HEAL_TIMEOUT_SECONDS = original_timeout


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
    _, engine = _stub_resolver(monkeypatch, BrowserdEndpoint("cid-1"))
    _, headers = asyncio.run(_browserd_base(engine, "sid-1", "user-1"))
    assert "X-Browserd-Token" not in headers
    assert json.loads(base64.b64decode(headers["X-Blade-Browser-Home"])) == home


@pytest.mark.asyncio
@pytest.mark.parametrize("closing", [False, True])
async def test_browser_mirror_keeps_provider_node_after_placement_moves(monkeypatch, closing):
    from blade_agent.host.sandbox import cluster_route
    from blade_agent.server.routes import sessions

    endpoint = BrowserdEndpoint(container_id="container-a")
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
        assert "X-Browserd-Token" not in headers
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
                   and "X-Browserd-Token" not in r.headers for r in requests)


@pytest.mark.asyncio
async def test_internal_heal_checks_owner_before_reusing_warmup(monkeypatch):
    from blade_agent.server.routes import internal_runner
    from blade_agent.server.routes import session_browser
    from fastapi import HTTPException

    calls = []

    def owned(engine, lookup):
        calls.append((lookup.session_id, lookup.user_id))
        if lookup.user_id != "alice":
            raise HTTPException(404, "找不到会话")

    async def heal(session_id, user_id):
        calls.append("warmup")
        return session_browser._HealOutcome(False, True)

    monkeypatch.setattr(internal_runner, "_owned_session", owned)
    monkeypatch.setattr(session_browser, "_self_heal_browserd", heal)
    lookup = internal_runner.RunLookup(session_id="s1", user_id="alice")
    assert await internal_runner.heal_browser(lookup, engine=object()) == {
        "healed": False, "timed_out": True,
    }
    with pytest.raises(HTTPException):
        await internal_runner.heal_browser(lookup.model_copy(update={"user_id": "bob"}), engine=object())
    assert calls == [("s1", "alice"), "warmup", ("s1", "bob")]


@pytest.mark.asyncio
async def test_disabled_wake_and_internal_heal_never_prepare_sandbox(monkeypatch):
    import json
    from blade_agent.server.routes import session_browser as mod
    from blade_agent.server import deps, capabilities
    async def disabled(_engine, _user):
        return {"enabled": False, "source": "node_prohibited"}
    monkeypatch.setattr(mod, "_browser_capability", disabled)
    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(mod, "_get_owned_session", lambda *args: None)
    calls = []
    class Pool:
        def ensure_user_block(self, user):
            calls.append(user)
            raise AssertionError("disabled browser attempted sandbox preparation")
    monkeypatch.setattr(deps, "get_sandbox_port_pool", lambda: Pool())
    response = await mod.wake_browser("owned", user_id="owner")
    assert response.status_code == 403
    body = json.loads(response.body)
    assert body["code"] == "BROWSER_DISABLED" and body["retryable"] is False
    assert body["source"] == "node_prohibited"
    outcome = await mod._self_heal_browserd("owned", "owner")
    assert outcome == mod._HealOutcome(False, False)
    assert calls == []
    async def oauth_allowed(_user):
        return {"status": "known", "capabilities": ["browser.use"]}
    monkeypatch.setattr(capabilities, "get_user_capabilities", oauth_allowed)
