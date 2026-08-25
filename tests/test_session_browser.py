"""沙盒浏览器镜像后端代理（WP2b）的针对性测试。

重点守：① browserd 宿主端口的落盘/读取往返；② browserd 未就绪时返回 503。
真实帧流/注入在 130.22 沙盒镜像端到端验证，不在单测覆盖。
"""

from __future__ import annotations

import pytest


from blade_agent.host.sandbox._docker_browserd import (
    browserd_dormant_file,
    browserd_port_file,
    browserd_token_file,
    is_browserd_dormant,
    mark_browserd_dormant,
    read_browserd_host_port,
    user_port_key,
)


def test_read_browserd_host_port_roundtrip() -> None:
    sid = "test-roundtrip-2026-0715"
    pf = browserd_port_file(sid)
    pf.unlink(missing_ok=True)
    assert read_browserd_host_port(sid) is None  # 未落盘
    pf.write_text("49153")
    try:
        assert read_browserd_host_port(sid) == 49153
    finally:
        pf.unlink(missing_ok=True)


def test_read_browserd_host_port_rejects_garbage() -> None:
    sid = "test-garbage-2026-0715"
    pf = browserd_port_file(sid)
    try:
        pf.write_text("not-a-port")
        assert read_browserd_host_port(sid) is None
        pf.write_text("0")
        assert read_browserd_host_port(sid) is None
    finally:
        pf.unlink(missing_ok=True)


def test_browserd_port_file_does_not_collide_across_similar_keys() -> None:
    """跟 test_session_app_mirror.py 同款回归：旧的"非法字符替换成 `_` 再截断到
    128 字符"编码不是单射，会让不同用户的端口/token 文件互相覆盖，见 appmirrord
    那边的同款测试注释。browserd_port_file 用的是同一套编码方案，同样要验证。"""
    key_a = "alice/example"
    key_b = "alice_example"
    assert browserd_port_file(key_a) != browserd_port_file(key_b)

    long_a = "a" * 200 + "-user-a"
    long_b = "a" * 200 + "-user-b"
    assert browserd_port_file(long_a) != browserd_port_file(long_b)


def test_browserd_base_not_ready_returns_503() -> None:
    """browserd 端口未落盘（沙盒未就绪）时走探测错误，不抛 HTTPException。"""
    from blade_agent.server.routes.session_browser import ProbeError, _browserd_base

    class _Engine:
        pass

    sid = "test-not-ready-2026-0715"
    browserd_port_file(sid).unlink(missing_ok=True)  # 确保无端口文件

    # _get_owned_session 需要一个存在且归属正确的会话；此处直接打桩绕过
    import blade_agent.server.routes.session_browser as mod

    original = mod._get_owned_session
    mod._get_owned_session = lambda engine, sid, uid: object()
    try:
        _browserd_base(_Engine(), sid, "user-1")
    except ProbeError as exc:
        assert exc.status_code == 503
    else:
        raise AssertionError("browserd 未就绪时应抛 ProbeError")
    finally:
        mod._get_owned_session = original


def test_browserd_base_reports_reaped_persistent_sandbox_as_dormant(
    tmp_path,
    monkeypatch,
) -> None:
    """空闲回收是明确状态，不能继续代理到旧端口制造 502。"""
    import blade_agent.host.sandbox._docker_browserd as browserd_module
    from blade_agent.server.routes.session_browser import ProbeError, _browserd_base

    monkeypatch.setattr(browserd_module.tempfile, "gettempdir", lambda: str(tmp_path))

    class _Engine:
        browser_mirror_enabled = True

    sid = "test-dormant-browser-2026-0810"
    uid = "test-dormant-user-2026-0810"
    user_key = user_port_key(uid)
    port_file = browserd_port_file(user_key)
    token_file = browserd_token_file(user_key)
    marker = browserd_dormant_file(uid)
    import blade_agent.server.routes.session_browser as mod

    original = mod._get_owned_session
    mod._get_owned_session = lambda engine, session_id, user_id: object()
    try:
        port_file.write_text("49157")
        token_file.write_text("stale-token")
        mark_browserd_dormant(uid)

        assert is_browserd_dormant(uid)
        assert not port_file.exists()
        assert not token_file.exists()
        with pytest.raises(ProbeError) as caught:
            _browserd_base(_Engine(), sid, uid)
        assert caught.value.status_code == 410
        assert caught.value.detail == "浏览器已休眠"
    finally:
        mod._get_owned_session = original
        port_file.unlink(missing_ok=True)
        token_file.unlink(missing_ok=True)
        marker.unlink(missing_ok=True)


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
async def test_reaper_marks_default_persistent_browser_as_dormant(
    tmp_path,
    monkeypatch,
) -> None:
    import blade_agent.host.sandbox._docker_browserd as browserd_module
    from blade_agent.host.sandbox._docker_reaper import _reap_containers

    monkeypatch.setattr(browserd_module.tempfile, "gettempdir", lambda: str(tmp_path))

    uid = "test-reaper-dormant-user-2026-0810"
    marker = browserd_dormant_file(uid)

    class _Container:
        short_id = "dormant-container"
        status = "running"
        labels = {
            "blade.session_id": "session-1",
            "blade.sandbox_type": "default",
            "blade.persistent": "true",
            "blade.user_id": uid,
        }

        def reload(self) -> None:
            return None

        def stop(self, timeout: int) -> None:
            assert timeout == 10
            self.status = "exited"

    async def old_heartbeat(container, *, grace_period_sec: int) -> float:
        del container, grace_period_sec
        return 0.0

    marker.unlink(missing_ok=True)
    try:
        await _reap_containers(
            [_Container()],
            timeout_sec=1,
            grace_period_sec=0,
            read_last_active_func=old_heartbeat,
            on_reap=None,
        )
        assert is_browserd_dormant(uid)
    finally:
        marker.unlink(missing_ok=True)


@pytest.mark.asyncio
async def test_wake_browser_triggers_warmup_with_reconnect_source() -> None:
    """休眠状态下唯一能拉起容器的路径：直接调用跟 socket connect / chat 发送
    同一套 warmup_user_sandbox（见 _engine_runtime.py），而不是像本模块其余
    端点那样只读端口文件转发——那些端点从不触碰容器生命周期，休眠标记不会
    因为用户点"重新连接"而被清掉。"""
    from types import SimpleNamespace

    import blade_agent.server.deps as deps
    import blade_agent.server.routes.session_browser as mod

    captured: dict[str, object] = {}

    class _Pool:
        def ensure_user_block(self, user_id):
            captured["ensure_user_block"] = user_id
            return ["binding-a"]

    class _Engine:
        def get_session(self, session_id):
            del session_id
            return SimpleNamespace(user_id="user-1")

        async def warmup_user_sandbox(self, user_id, *, source, port_bindings=None):
            captured["user_id"] = user_id
            captured["source"] = source
            captured["port_bindings"] = port_bindings

    original_get_engine = mod.get_engine
    original_get_pool = deps.get_sandbox_port_pool
    mod.get_engine = lambda: _Engine()
    deps.get_sandbox_port_pool = lambda: _Pool()
    try:
        response = await mod.wake_browser("sess-a", user_id="user-1")
    finally:
        mod.get_engine = original_get_engine
        deps.get_sandbox_port_pool = original_get_pool

    assert response.status_code == 204
    assert captured["source"] == "browser:reconnect"
    assert captured["user_id"] == "user-1"
    assert captured["port_bindings"] == ["binding-a"]
    assert captured["ensure_user_block"] == "user-1"


@pytest.mark.asyncio
async def test_wake_browser_is_best_effort_on_warmup_failure() -> None:
    """warmup 本身抛异常（比如 docker 层出错）不该让这个端点跟着报错——前端
    靠后续的 health/WS 探测结果收尾,不依赖这里的返回码。"""
    from types import SimpleNamespace

    import blade_agent.server.deps as deps
    import blade_agent.server.routes.session_browser as mod

    class _Pool:
        def ensure_user_block(self, user_id):
            del user_id
            return []

    class _Engine:
        def get_session(self, session_id):
            del session_id
            return SimpleNamespace(user_id="user-1")

        async def warmup_user_sandbox(self, user_id, *, source, port_bindings=None):
            del user_id, source, port_bindings
            raise RuntimeError("docker boom")

    original_get_engine = mod.get_engine
    original_get_pool = deps.get_sandbox_port_pool
    mod.get_engine = lambda: _Engine()
    deps.get_sandbox_port_pool = lambda: _Pool()
    try:
        response = await mod.wake_browser("sess-a", user_id="user-1")
    finally:
        mod.get_engine = original_get_engine
        deps.get_sandbox_port_pool = original_get_pool

    assert response.status_code == 204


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
    session_app_mirror.py 的 _strip_extra_params 是同一个模式同一个坑）。"""
    from blade_agent.server.routes.session_browser import _strip_session_param

    assert _strip_session_param("token=secret-user-token&q=80") == "q=80"
    assert _strip_session_param("q=80&token=secret-user-token") == "q=80"
    assert (
        _strip_session_param("session=x&token=secret-user-token&q=80") == "q=80"
    )


def test_read_browserd_token_prefers_user_key() -> None:
    """token 读取优先级与端口一致：用户键（持久沙盒权威份）优先于会话键。"""
    from blade_agent.host.sandbox._docker_browserd import (
        browserd_token_file,
        read_browserd_token,
        user_port_key,
    )

    sid = "test-token-2026-0716"
    uid = "tok-user-2026-0716"
    sf, uf = browserd_token_file(sid), browserd_token_file(user_port_key(uid))
    try:
        assert read_browserd_token(sid, uid) is None  # 未落盘
        sf.write_text("stale-session-token\n")
        assert read_browserd_token(sid, uid) == "stale-session-token"  # 无用户份时兜底
        uf.write_text("fresh-user-token\n")
        assert read_browserd_token(sid, uid) == "fresh-user-token"  # 用户份优先
        assert read_browserd_token(sid) == "stale-session-token"  # 无 user_id 走会话键
    finally:
        sf.unlink(missing_ok=True)
        uf.unlink(missing_ok=True)


def test_browserd_base_attaches_token_header() -> None:
    """token 已落盘时 _browserd_base 返回 X-Browserd-Token 头；未落盘返回空头。"""
    from blade_agent.host.sandbox._docker_browserd import (
        browserd_port_file,
        browserd_token_file,
    )
    from blade_agent.server.routes.session_browser import _browserd_base

    class _Engine:
        def __getattr__(self, name):  # _get_owned_session 走 engine 内部结构，直接短路
            raise AssertionError(f"unexpected attr {name}")

    sid = "test-base-token-2026-0716"
    pf, tf = browserd_port_file(sid), browserd_token_file(sid)
    import blade_agent.server.routes.session_browser as sb

    orig = sb._get_owned_session
    sb._get_owned_session = lambda *a, **k: None
    try:
        pf.write_text("49155")
        base, headers = _browserd_base(_Engine(), sid, None)
        assert base.endswith(":49155")
        assert headers == {}  # 无 token 文件 → 不带头（browserd 会拒，代理如实透传其 403）
        tf.write_text("sekret\n")
        _, headers = _browserd_base(_Engine(), sid, None)
        assert headers == {"X-Browserd-Token": "sekret"}
    finally:
        sb._get_owned_session = orig
        pf.unlink(missing_ok=True)
        tf.unlink(missing_ok=True)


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
        lambda timeout: _Client(),
    )
    response = await _passthrough("GET", "http://127.0.0.1:9/health", None, {})
    assert response.status_code == 502
    assert "browserd 不可达" in response.body.decode()
