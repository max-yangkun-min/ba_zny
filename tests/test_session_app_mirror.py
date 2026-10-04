"""沙盒通用应用镜像后端代理（WP3）的针对性测试。

重点守：① appmirrord 宿主端口/token 的落盘/读取往返；② 无条件注入意味着没有
功能开关 404 这一层，只有"未就绪"的 503；③ query 参数清洗不泄漏跨会话信息；
④ daemon 运行时会话与非本人会话的真实（非打桩）拒绝路径；⑤ /health、/stream
两个端点在真实 FastAPI app 里的行为。真实帧流/注入在真实沙盒镜像端到端验证，
不在单测覆盖（同 test_session_browser.py 的既有边界）。
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from auth_test_utils import get_current_auth_harness
from blade_agent.host.sandbox._docker_appmirrord import (
    appmirrord_port_file,
    read_appmirrord_host_port,
)
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_session_runtime_index, get_user_db


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace))


def _ensure_user(user_id: str) -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")


def _auth(user_id: str) -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id, preferred_username=f"user-{user_id}"
    )
    return {"Authorization": f"Bearer {token}"}


def _create_session(client: TestClient, user_id: str) -> str:
    response = client.post(
        "/api/sessions", headers=_auth(user_id), json={"intent": "app-mirror test"}
    )
    assert response.status_code == 200
    return str(response.json()["session_id"])


def test_appmirrord_recovery_header_is_exposed_cross_origin(tmp_path: Path) -> None:
    """内置 Web 指向另一后端 origin 时也必须能读取恢复中的明确标记。"""
    client = _make_client(tmp_path)

    response = client.get("/api/version", headers={"Origin": "https://web.example"})

    assert response.status_code == 200
    exposed = response.headers["Access-Control-Expose-Headers"].split(",")
    assert "X-Blade-Appmirrord-Recovery" in {item.strip() for item in exposed}


def test_read_appmirrord_host_port_roundtrip() -> None:
    sid = "test-appmirror-roundtrip-2026-0809"
    pf = appmirrord_port_file(sid)
    pf.unlink(missing_ok=True)
    assert read_appmirrord_host_port(sid) is None
    pf.write_text("49160")
    try:
        assert read_appmirrord_host_port(sid) == 49160
    finally:
        pf.unlink(missing_ok=True)


def test_read_appmirrord_host_port_rejects_garbage() -> None:
    sid = "test-appmirror-garbage-2026-0809"
    pf = appmirrord_port_file(sid)
    try:
        pf.write_text("not-a-port")
        assert read_appmirrord_host_port(sid) is None
        pf.write_text("0")
        assert read_appmirrord_host_port(sid) is None
    finally:
        pf.unlink(missing_ok=True)


def test_appmirrord_port_file_does_not_collide_across_similar_keys() -> None:
    """真实的跨用户越权访问缺口（Codex review 指出）：旧实现把非法字符统一替换
    成 `_` 再截断到 128 字符——不是单射，`alice/example` 和 `alice_example` 替换
    后会变成同一个字符串，端口/token 文件互相覆盖，后一个用户读到前一个用户的
    鉴权 token 和端口，暴露对方正在被镜像的实时桌面画面。验证改用哈希摘要之后，
    两个不同的原始 key 得到不同的落盘路径。"""
    key_a = "alice/example"
    key_b = "alice_example"  # 旧的字符替换规则下会跟 key_a 撞成同一个文件名
    assert appmirrord_port_file(key_a) != appmirrord_port_file(key_b)

    # 超长 key（模拟真实 OAuth subject）前 128 字符相同、只在更后面不同——旧的
    # 截断规则同样会让它们撞成同一个文件。
    long_a = "a" * 200 + "-user-a"
    long_b = "a" * 200 + "-user-b"
    assert appmirrord_port_file(long_a) != appmirrord_port_file(long_b)


def test_appmirrord_base_not_ready_returns_503() -> None:
    """无条件注入，没有功能开关；appmirrord 端口未落盘（沙盒未就绪）时走探测
    错误，不抛 HTTPException——这个端点被前端按固定间隔轮询，"沙盒未就绪"是
    会话刚开始时完全正常、会稳定重复出现的状态，raise HTTPException(5xx) 会
    被 Sentry 的 Starlette integration 当成 error 记下来，同款坑 browserd 那边
    已经踩过、修过（Codex review 指出）。"""
    from blade_agent.server.routes.session_app_mirror import (
        ProbeError,
        _appmirrord_base,
    )

    sid = "test-appmirror-not-ready-2026-0809"
    appmirrord_port_file(sid).unlink(missing_ok=True)

    import blade_agent.server.routes.session_app_mirror as mod

    original = mod._get_owned_session
    mod._get_owned_session = lambda engine, sid, uid: object()
    try:
        _appmirrord_base(None, sid, "user-1")
    except ProbeError as exc:
        assert exc.status_code == 503
    else:
        raise AssertionError("appmirrord 未就绪时应抛 ProbeError")
    finally:
        mod._get_owned_session = original


def test_strip_extra_params_drops_session_keeps_others() -> None:
    from blade_agent.server.routes.session_app_mirror import _strip_extra_params

    assert _strip_extra_params("session=other-session-id&q=80") == "q=80"
    assert _strip_extra_params("q=80&auto=1") == "q=80&auto=1"
    assert _strip_extra_params("") == ""


def test_strip_extra_params_drops_token() -> None:
    """token= 是前端 getAuthedUrl 拼给服务端鉴权用的，鉴权中间件早于这个函数
    消费完，绝不能原样转发进沙盒里的 appmirrord——否则项目代码能截获一份
    可重放的用户凭据（Codex review 发现的真实安全问题）。"""
    from blade_agent.server.routes.session_app_mirror import _strip_extra_params

    assert _strip_extra_params("token=secret-user-token&q=80") == "q=80"
    assert _strip_extra_params("q=80&token=secret-user-token") == "q=80"
    assert _strip_extra_params("session=x&token=secret-user-token&q=80") == "q=80"


def test_read_appmirrord_token_uses_only_authoritative_user_key() -> None:
    """持久沙盒不能在用户 token 丢失时回退到某个会话的旧副本。"""
    from blade_agent.host.sandbox._docker_appmirrord import (
        appmirrord_token_file,
        read_appmirrord_token,
    )
    from blade_agent.host.sandbox._docker_appmirrord import user_port_key

    sid = "test-appmirror-token-2026-0809"
    uid = "tok-user-appmirror-2026-0809"
    sf, uf = appmirrord_token_file(sid), appmirrord_token_file(user_port_key(uid))
    try:
        assert read_appmirrord_token(sid, uid) is None
        sf.write_text("stale-session-token\n")
        assert read_appmirrord_token(sid, uid) is None
        uf.write_text("fresh-user-token\n")
        assert read_appmirrord_token(sid, uid) == "fresh-user-token"
        assert read_appmirrord_token(sid) == "stale-session-token"
    finally:
        sf.unlink(missing_ok=True)
        uf.unlink(missing_ok=True)


def test_appmirrord_base_attaches_token_header() -> None:
    """token 已落盘时 _appmirrord_base 返回 X-Appmirrord-Token 头；未落盘返回空头。"""
    from blade_agent.host.sandbox._docker_appmirrord import (
        appmirrord_port_file,
        appmirrord_token_file,
    )
    from blade_agent.server.routes.session_app_mirror import _appmirrord_base

    sid = "test-appmirror-base-token-2026-0809"
    pf, tf = appmirrord_port_file(sid), appmirrord_token_file(sid)
    import blade_agent.server.routes.session_app_mirror as mod

    orig = mod._get_owned_session
    mod._get_owned_session = lambda *a, **k: None
    try:
        pf.write_text("49161")
        base, headers = _appmirrord_base(None, sid, None)
        assert base.endswith(":49161")
        assert headers == {}
        tf.write_text("sekret\n")
        _, headers = _appmirrord_base(None, sid, None)
        assert headers == {"X-Appmirrord-Token": "sekret"}
    finally:
        mod._get_owned_session = orig
        pf.unlink(missing_ok=True)
        tf.unlink(missing_ok=True)


def test_app_mirror_health_not_ready_returns_503_via_real_app(tmp_path: Path) -> None:
    """走真实 create_app + 真实会话（不打桩 _get_owned_session），appmirrord
    端口未落盘时应该 503——同时验证了本人会话的鉴权真实通过。用真实 TestClient
    发请求（不是直接调用 _appmirrord_base）还顺带验证了 ProbeError 真的被
    app_mirror_health 自己接住转成了 Response，没有原样往外传：Starlette 的
    TestClient 默认会把 ASGI app 里没被捕获的异常直接原样抛给调用方（不是
    降级成 500 响应），如果路由漏了 except ProbeError，这条测试会直接因为
    未处理异常报错，不是拿到错的状态码那么温和（Codex review 指出：ProbeError
    如果没被 catch，就跟以前直接 raise HTTPException 一样会被 Sentry 记下来，
    这条测试就是防止这个 catch 被悄悄删掉）。"""
    client = _make_client(tmp_path)
    session_id = _create_session(client, "owner-1")
    appmirrord_port_file(session_id).unlink(missing_ok=True)

    resp = client.get(
        f"/api/sessions/{session_id}/app-mirror/health", headers=_auth("owner-1")
    )
    assert resp.status_code == 503


def test_app_mirror_health_rejects_non_owner_via_real_get_owned_session(
    tmp_path: Path,
) -> None:
    """非本人会话应该被真实的 _get_owned_session 拒绝（不打桩），不是 503。"""
    client = _make_client(tmp_path)
    session_id = _create_session(client, "owner-2")

    resp = client.get(
        f"/api/sessions/{session_id}/app-mirror/health", headers=_auth("intruder-2")
    )
    assert resp.status_code == 403


def test_app_mirror_health_unknown_session_returns_404(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    resp = client.get(
        "/api/sessions/does-not-exist-2026-0816/app-mirror/health",
        headers=_auth("someone-3"),
    )
    assert resp.status_code == 404


def test_app_mirror_health_daemon_session_returns_404(tmp_path: Path) -> None:
    """daemon 运行时会话（无 Docker 沙盒/appmirrord）应该 404，而不是走到
    503（未就绪）——_is_daemon_session 分支需要在 404 之前短路。"""
    client = _make_client(tmp_path)
    session_id = _create_session(client, "owner-4")
    runtime_index = get_session_runtime_index()
    runtime_index.delete(session_id)
    runtime_index.bind(session_id, "daemon")

    resp = client.get(
        f"/api/sessions/{session_id}/app-mirror/health", headers=_auth("owner-4")
    )
    assert resp.status_code == 404


class _FakeAppmirrordResponse:
    def __init__(self, status_code: int, payload: dict) -> None:
        self.status_code = status_code
        self._payload = payload
        self.headers: dict[str, str] = {"content-type": "application/json"}

    @property
    def content(self) -> bytes:
        import json

        return json.dumps(self._payload).encode("utf-8")

    def json(self) -> dict:
        return self._payload


class _FakeAppmirrordClient:
    """按请求路径分流返回假响应：/health 与 /internal/status 各自独立可控，
    模拟 app_mirror_health 端点内部依次发出的两次请求。"""

    def __init__(self, responses: dict[str, _FakeAppmirrordResponse]) -> None:
        self._responses = responses

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return None

    async def request(self, method: str, url: str, **kwargs):
        for suffix, resp in self._responses.items():
            if url.endswith(suffix):
                return resp
        raise AssertionError(f"unexpected url in test: {url}")

    async def get(self, url: str, **kwargs):
        return await self.request("GET", url, **kwargs)


def _patch_appmirrord_http(
    monkeypatch: pytest.MonkeyPatch, responses: dict[str, _FakeAppmirrordResponse]
) -> None:
    monkeypatch.setattr(
        "blade_agent.server.routes.session_app_mirror.httpx.AsyncClient",
        lambda **_kwargs: _FakeAppmirrordClient(responses),
    )


@pytest.mark.asyncio
async def test_global_token_403_triggers_one_heal_and_one_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """全局 token 被拒绝时只做一次受控自愈，不进入 15 秒冷却循环。"""
    from starlette.responses import Response
    from blade_agent.server.routes import session_app_mirror as mod

    calls = 0
    heals = 0

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(
        mod,
        "_appmirrord_base",
        lambda engine, session_id, user_id: (
            "http://127.0.0.1:49179",
            {"X-Appmirrord-Token": "token"},
        ),
    )

    async def fake_passthrough(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            return Response(b"forbidden\n", status_code=403)
        return Response(b'{"data":{"ok":true}}', status_code=200)

    async def fake_heal(
        session_id: str, user_id: str, rejected_token: str | None
    ) -> str:
        nonlocal heals
        heals += 1
        assert rejected_token == "token"
        return "healed"

    monkeypatch.setattr(mod, "_passthrough", fake_passthrough)
    monkeypatch.setattr(mod, "_self_heal_appmirrord", fake_heal)

    response = await mod._proxy_with_token_self_heal(
        "session-403", "user-403", "GET", "/health",
        base="http://127.0.0.1:49179", headers={"X-Appmirrord-Token": "token"}
    )

    assert response.status_code == 200
    assert calls == 2
    assert heals == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("rejected_token", ["rejected-old-token", None])
async def test_late_stale_403_does_not_rotate_recovered_token(
    monkeypatch: pytest.MonkeyPatch, rejected_token: str | None
) -> None:
    """上一代 token 的迟到 403 只用当前 token 重试，不能触发第二次 daemon 重启。"""
    from blade_agent.server.routes import session_app_mirror as mod

    user_id = "user-late-stale-403"
    mod._heal_tasks.pop(user_id, None)
    monkeypatch.setattr(mod, "read_appmirrord_token", lambda *args: "current-token")

    def unexpected_rotate(*args) -> None:
        raise AssertionError("stale 403 must not rotate the current token")

    monkeypatch.setattr(mod, "rotate_appmirrord_token", unexpected_rotate)

    outcome = await mod._self_heal_appmirrord(
        "session-late-stale-403", user_id, rejected_token
    )

    assert outcome == "healed"


@pytest.mark.asyncio
async def test_global_token_rejection_after_heal_stays_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """warmup 结束但新进程尚未采用 token 时，不能把第二个 403 交给前端终止轮询。"""
    from starlette.responses import Response
    from blade_agent.server.routes import session_app_mirror as mod

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(
        mod,
        "_appmirrord_base",
        lambda engine, session_id, user_id: (
            "http://127.0.0.1:49179",
            {"X-Appmirrord-Token": "token"},
        ),
    )

    async def rejected(*args, **kwargs):
        return Response(b"forbidden\n", status_code=403)

    async def healed(
        session_id: str, user_id: str, rejected_token: str | None
    ) -> str:
        return "healed"

    monkeypatch.setattr(mod, "_passthrough", rejected)
    monkeypatch.setattr(mod, "_self_heal_appmirrord", healed)

    response = await mod._proxy_with_token_self_heal(
        "session-403", "user-403", "GET", "/health",
        base="http://127.0.0.1:49179", headers={"X-Appmirrord-Token": "token"}
    )

    assert response.status_code == 503
    assert mod._RECOVERY_HEADER not in response.headers


@pytest.mark.asyncio
async def test_token_recovery_timeout_has_explicit_recovery_signal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """只有仍在后台恢复的 503 才允许前端不消耗有限重试次数。"""
    from starlette.responses import Response
    from blade_agent.server.routes import session_app_mirror as mod

    monkeypatch.setattr(mod, "get_engine", lambda: object())
    monkeypatch.setattr(
        mod,
        "_appmirrord_base",
        lambda engine, session_id, user_id: (
            "http://127.0.0.1:49179",
            {"X-Appmirrord-Token": "token"},
        ),
    )

    async def rejected(*args, **kwargs):
        return Response(b"forbidden\n", status_code=403)

    async def recovering(
        session_id: str, user_id: str, rejected_token: str | None
    ) -> str:
        return "recovering"

    monkeypatch.setattr(mod, "_passthrough", rejected)
    monkeypatch.setattr(mod, "_self_heal_appmirrord", recovering)

    response = await mod._proxy_with_token_self_heal(
        "session-403", "user-403", "GET", "/health",
        base="http://127.0.0.1:49179", headers={"X-Appmirrord-Token": "token"}
    )

    assert response.status_code == 503
    assert response.headers[mod._RECOVERY_HEADER] == "in-progress"


def test_stream_global_token_rejection_is_detected() -> None:
    """WebSocket 握手的 403 必须进入与 REST 相同的自愈分支。"""
    from types import SimpleNamespace
    from blade_agent.server.routes import session_app_mirror as mod

    rejected = OSError("handshake rejected")
    rejected.response = SimpleNamespace(status_code=403)  # type: ignore[attr-defined]
    assert mod._is_ws_global_token_rejection(rejected) is True

    unavailable = OSError("upstream unavailable")
    unavailable.response = SimpleNamespace(status_code=503)  # type: ignore[attr-defined]
    assert mod._is_ws_global_token_rejection(unavailable) is False


@pytest.mark.asyncio
async def test_stream_403_heals_and_retries_once(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """健康轮询停止后，stream 自己也能从陈旧全局 token 恢复。"""
    from types import SimpleNamespace
    from blade_agent.server.routes import session_app_mirror as mod

    # app_mirror_stream 无条件走 deps.get_engine()（`engine = get_engine()`），
    # 不依赖同文件/同分片里别的测试先建 app 初始化全局引擎——分片把测试按
    # duration 拆到不同 worker 后，这个前提不再成立。
    _make_client(tmp_path)

    class FakeWebSocket:
        url = SimpleNamespace(query="token=user-token")

        def __init__(self) -> None:
            self.accepted = False

        async def accept(self) -> None:
            self.accepted = True

    class Connected:
        async def __aenter__(self):
            return object()

        async def __aexit__(self, *args):
            return None

    websocket = FakeWebSocket()
    connect_calls = 0
    pump_calls = 0
    heal_calls = 0

    async def authenticate(*args, **kwargs):
        return SimpleNamespace(user_id="user-403")

    def connect(*args, **kwargs):
        nonlocal connect_calls
        connect_calls += 1
        if connect_calls == 1:
            rejected = OSError("handshake rejected")
            rejected.response = SimpleNamespace(status_code=403)  # type: ignore[attr-defined]
            raise rejected
        return Connected()

    async def pump(*args, **kwargs):
        nonlocal pump_calls
        pump_calls += 1

    async def heal(*args, **kwargs):
        nonlocal heal_calls
        heal_calls += 1
        assert args[2] == "token"
        return "healed"

    monkeypatch.setattr(mod, "authenticate_request", authenticate)
    monkeypatch.setattr(
        mod,
        "_appmirrord_base",
        lambda engine, session_id, user_id: (
            "http://127.0.0.1:49179",
            {"X-Appmirrord-Token": "token"},
        ),
    )
    monkeypatch.setattr(mod.websockets, "connect", connect)
    monkeypatch.setattr(mod, "pump_bidirectional", pump)
    monkeypatch.setattr(mod, "_self_heal_appmirrord", heal)

    await mod.app_mirror_stream(websocket, "session-403")  # type: ignore[arg-type]

    assert websocket.accepted is True
    assert connect_calls == 2
    assert heal_calls == 1
    assert pump_calls == 1


def test_app_mirror_health_reports_running_true_when_target_active(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """appmirrord 就绪且 /internal/status 报告有目标在跑时，/health 响应体要
    带上 running=true——这是前端判断要不要展示「电脑镜像」标签页的依据，不再
    依赖猜 agent 的 bash 命令文本（覆盖"通过 Solution 工具函数间接调用 computer
    launch，前端历史消息扫描不到"这种场景）。"""
    client = _make_client(tmp_path)
    session_id = _create_session(client, "owner-6")
    appmirrord_port_file(session_id).write_text("49170")
    _patch_appmirrord_http(
        monkeypatch,
        {
            "/health": _FakeAppmirrordResponse(200, {"data": {"ok": True}}),
            "/internal/status": _FakeAppmirrordResponse(
                200,
                {"data": {"running": True, "exec": "/opt/apps/afsim/bin/warlock.sh"}},
            ),
        },
    )

    resp = client.get(
        f"/api/sessions/{session_id}/app-mirror/health", headers=_auth("owner-6")
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["data"]["ok"] is True
    assert body["data"]["running"] is True
    # exec/args 这类 /internal/status 的其余字段不应该被带出来——running 是唯一
    # 允许穿透到公开 /health 响应的信息。
    assert "exec" not in body["data"]


def test_app_mirror_health_reports_running_false_when_no_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _make_client(tmp_path)
    session_id = _create_session(client, "owner-7")
    appmirrord_port_file(session_id).write_text("49171")
    _patch_appmirrord_http(
        monkeypatch,
        {
            "/health": _FakeAppmirrordResponse(200, {"data": {"ok": True}}),
            "/internal/status": _FakeAppmirrordResponse(
                200, {"data": {"running": False}}
            ),
        },
    )

    resp = client.get(
        f"/api/sessions/{session_id}/app-mirror/health", headers=_auth("owner-7")
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["running"] is False


def test_app_mirror_health_running_defaults_false_when_status_query_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """/internal/status 查询失败（比如 appmirrord 自愈重启中）不应该拖垮
    /health 本身——保守按"没有运行"处理，200 照常返回。"""
    client = _make_client(tmp_path)
    session_id = _create_session(client, "owner-8")
    appmirrord_port_file(session_id).write_text("49172")

    class _FailingStatusClient(_FakeAppmirrordClient):
        async def request(self, method: str, url: str, **kwargs):
            if url.endswith("/internal/status"):
                import httpx

                raise httpx.ConnectError("connection refused")
            return await super().request(method, url, **kwargs)

    monkeypatch.setattr(
        "blade_agent.server.routes.session_app_mirror.httpx.AsyncClient",
        lambda **_kwargs: _FailingStatusClient(
            {"/health": _FakeAppmirrordResponse(200, {"data": {"ok": True}})}
        ),
    )

    resp = client.get(
        f"/api/sessions/{session_id}/app-mirror/health", headers=_auth("owner-8")
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["running"] is False


def test_app_mirror_stream_forwards_authenticated_session_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """appmirrord 现在按 session 隔离目标（同一容器内可能同时有多份虚拟
    屏幕），/stream 转发时必须带上服务端已鉴权的 session_id，而不能相信
    客户端 query 里可能带的 session——否则一个会话能通过伪造 ?session=
    读到另一个会话的画面，绕过会话归属校验（见 _strip_extra_params 丢弃
    客户端 session 参数、app_mirror_stream 显式改拼真实 session_id 的注释）。
    """
    client = _make_client(tmp_path)
    session_id = _create_session(client, "owner-9")
    appmirrord_port_file(session_id).write_text("49173")

    captured_urls: list[str] = []

    def _fake_connect(url: str, **kwargs):
        captured_urls.append(url)
        raise OSError("stop-before-real-connect: 只用来截获转发 URL")

    monkeypatch.setattr(
        "blade_agent.server.routes.session_app_mirror.websockets.connect",
        _fake_connect,
    )

    # 连接本身能握手成功（appmirrord 端口已就绪），断线发生在握手之后——跟
    # test_app_mirror_stream_closes_when_not_ready（未就绪、握手阶段就拒绝）
    # 是不同的失败点，所以这里要先进 with 块再等断线，而不是指望 connect 本身
    # 抛异常。
    with client.websocket_connect(
        f"/api/sessions/{session_id}/app-mirror/stream?session=someone-elses-session",
        headers=_auth("owner-9"),
    ) as ws:
        with pytest.raises(WebSocketDisconnect):
            ws.receive_text()

    assert len(captured_urls) == 1
    assert f"session={session_id}" in captured_urls[0]
    assert "someone-elses-session" not in captured_urls[0]


def test_app_mirror_stream_closes_when_not_ready(tmp_path: Path) -> None:
    """appmirrord 未就绪时，/stream 应该在握手阶段就拒绝，而不是接受连接后
    再挂起——同 _appmirrord_base 503 分支复用的鉴权判断。"""
    client = _make_client(tmp_path)
    session_id = _create_session(client, "owner-5")
    appmirrord_port_file(session_id).unlink(missing_ok=True)

    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            f"/api/sessions/{session_id}/app-mirror/stream",
            headers=_auth("owner-5"),
        ):
            pass
