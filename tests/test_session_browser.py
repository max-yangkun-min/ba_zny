"""沙盒浏览器镜像后端代理（WP2b）的针对性测试。

重点守：① browserd 宿主端口的落盘/读取往返；② 功能开关关闭时路由整体不可用；
③ browserd 未就绪时返回 503。真实帧流/注入在 130.22 沙盒镜像端到端验证，不在单测覆盖。
"""

from __future__ import annotations


from blade_agent.host.sandbox._docker_browserd import (
    browserd_port_file,
    read_browserd_host_port,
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


def test_browserd_base_gated_by_feature_flag() -> None:
    """功能开关关闭时 _browserd_base 抛 404（路由整体不可用）。"""
    from fastapi import HTTPException

    from blade_agent.server.routes.session_browser import _browserd_base

    class _Engine:
        browser_mirror_enabled = False

    try:
        _browserd_base(_Engine(), "sess-1", "user-1")
    except HTTPException as exc:
        assert exc.status_code == 404
    else:
        raise AssertionError("功能关闭时应抛 404")


def test_browserd_base_not_ready_returns_503() -> None:
    """开关开启但 browserd 端口未落盘（沙盒未就绪）时抛 503。"""
    from fastapi import HTTPException

    from blade_agent.server.routes.session_browser import _browserd_base

    class _Engine:
        browser_mirror_enabled = True

    sid = "test-not-ready-2026-0715"
    browserd_port_file(sid).unlink(missing_ok=True)  # 确保无端口文件

    # _get_owned_session 需要一个存在且归属正确的会话；此处直接打桩绕过
    import blade_agent.server.routes.session_browser as mod

    original = mod._get_owned_session
    mod._get_owned_session = lambda engine, sid, uid: object()
    try:
        _browserd_base(_Engine(), sid, "user-1")
    except HTTPException as exc:
        assert exc.status_code == 503
    else:
        raise AssertionError("browserd 未就绪时应抛 503")
    finally:
        mod._get_owned_session = original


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
        browser_mirror_enabled = True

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
