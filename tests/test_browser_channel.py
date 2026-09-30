"""浏览器插件通道测试：BrowserChannelManager 单测 + WebSocket/REST 集成测试。"""

from __future__ import annotations

import asyncio

from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from blade_agent.server import deps
from blade_agent.server.app import create_app
from blade_agent.server.browser import routes as browser_routes
from blade_agent.server.browser.manager import (
    BrowserChannelError,
    BrowserChannelManager,
)


pytestmark = pytest.mark.usefixtures("offline_app_runtime")

# ---------------------------------------------------------------------------
# BrowserChannelManager 单测
# ---------------------------------------------------------------------------


def _collector():
    sent: list[dict] = []

    async def send(message: dict) -> None:
        sent.append(message)

    return sent, send


@pytest.mark.asyncio
async def test_command_roundtrip_resolves_future() -> None:
    manager = BrowserChannelManager()
    sent, send = _collector()
    client = manager.register_client("u1", "ext-1", send)
    await manager.bind(client, tab_id=5, session_id="sess-1")

    task = asyncio.ensure_future(
        manager.send_command(user_id="u1", session_id="sess-1", action="click", args={})
    )
    await asyncio.sleep(0)
    assert sent[0]["type"] == "execute"
    assert sent[0]["tab_id"] == 5
    manager.resolve_result(client, sent[0]["id"], {"ok": True, "data": {"x": 1}, "error": None})
    result = await task
    assert result["ok"] is True


@pytest.mark.asyncio
async def test_open_routes_to_latest_client_and_binds() -> None:
    manager = BrowserChannelManager()
    sent_old, send_old = _collector()
    sent_new, send_new = _collector()
    manager.register_client("u1", "ext-old", send_old)
    await asyncio.sleep(0.01)  # 保证 connected_at 有先后
    new_client = manager.register_client("u1", "ext-new", send_new)

    task = asyncio.ensure_future(
        manager.send_command(
            user_id="u1", session_id="sess-1", action="open", args={"url": "https://a.com"}
        )
    )
    await asyncio.sleep(0)
    assert not sent_old
    assert sent_new[0]["action"] == "open"
    manager.resolve_result(
        new_client, sent_new[0]["id"], {"ok": True, "data": {"tab_id": 42}, "error": None}
    )
    await task
    status = manager.status(user_id="u1", session_id="sess-1")
    assert status["bound_tab"] == {
        "tab_id": 42,
        "client_id": "ext-new",
        "url": "https://a.com",
        "title": None,
    }
    # open 成功后通知插件刷新绑定状态
    assert {"type": "bound", "tab_id": 42, "session_id": "sess-1"} in sent_new


@pytest.mark.asyncio
async def test_no_binding_raises_no_bound_tab() -> None:
    manager = BrowserChannelManager()
    _, send = _collector()
    manager.register_client("u1", "ext-1", send)
    with pytest.raises(BrowserChannelError) as exc:
        await manager.send_command(user_id="u1", session_id="sess-1", action="click", args={})
    assert exc.value.code == "no_bound_tab"


@pytest.mark.asyncio
async def test_offline_raises_extension_offline() -> None:
    manager = BrowserChannelManager()
    with pytest.raises(BrowserChannelError) as exc:
        await manager.send_command(user_id="u1", session_id="sess-1", action="open", args={})
    assert exc.value.code == "extension_offline"


@pytest.mark.asyncio
async def test_command_timeout() -> None:
    manager = BrowserChannelManager()
    _, send = _collector()
    client = manager.register_client("u1", "ext-1", send)
    await manager.bind(client, tab_id=5, session_id="sess-1")
    with pytest.raises(BrowserChannelError) as exc:
        await manager.send_command(
            user_id="u1", session_id="sess-1", action="click", args={}, timeout=0.01
        )
    assert exc.value.code == "command_timeout"


@pytest.mark.asyncio
async def test_send_failure_is_reported_as_extension_offline() -> None:
    """插件在选中后、真正下发前断线时，不能把传输异常冒成 REST 500。"""
    manager = BrowserChannelManager()

    async def send(_message: dict) -> None:
        raise RuntimeError("websocket is closed")

    client = manager.register_client("u1", "ext-1", send)
    await manager.bind(client, tab_id=5, session_id="sess-1")

    with pytest.raises(BrowserChannelError) as exc:
        await manager.send_command(
            user_id="u1", session_id="sess-1", action="click", args={}
        )

    assert exc.value.code == "extension_offline"
    assert manager.status(user_id="u1", session_id="sess-1")["online"] is False
    assert manager.status(user_id="u1", session_id="sess-1")["bound_tab"] is None


@pytest.mark.asyncio
async def test_websocket_disconnect_is_reported_as_extension_offline() -> None:
    manager = BrowserChannelManager()

    async def send(_message: dict) -> None:
        raise WebSocketDisconnect(code=1006)

    client = manager.register_client("u1", "ext-1", send)
    await manager.bind(client, tab_id=5, session_id="sess-1")

    with pytest.raises(BrowserChannelError) as exc:
        await manager.send_command(
            user_id="u1", session_id="sess-1", action="click", args={}
        )

    assert exc.value.code == "extension_offline"


@pytest.mark.asyncio
async def test_unbind_fails_inflight_with_stopped_by_user() -> None:
    manager = BrowserChannelManager()
    _, send = _collector()
    client = manager.register_client("u1", "ext-1", send)
    await manager.bind(client, tab_id=5, session_id="sess-1")
    task = asyncio.ensure_future(
        manager.send_command(user_id="u1", session_id="sess-1", action="click", args={})
    )
    await asyncio.sleep(0)
    manager.unbind(client, tab_id=5)
    with pytest.raises(BrowserChannelError) as exc:
        await task
    assert exc.value.code == "stopped_by_user"
    assert manager.status(user_id="u1", session_id="sess-1")["bound_tab"] is None


@pytest.mark.asyncio
async def test_disconnect_fails_inflight_and_clears_bindings() -> None:
    manager = BrowserChannelManager()
    _, send = _collector()
    client = manager.register_client("u1", "ext-1", send)
    await manager.bind(client, tab_id=5, session_id="sess-1")
    task = asyncio.ensure_future(
        manager.send_command(user_id="u1", session_id="sess-1", action="click", args={})
    )
    await asyncio.sleep(0)
    manager.unregister_client(client)
    with pytest.raises(BrowserChannelError) as exc:
        await task
    assert exc.value.code == "extension_offline"
    status = manager.status(user_id="u1", session_id="sess-1")
    assert status["online"] is False
    assert status["bound_tab"] is None


@pytest.mark.asyncio
async def test_late_result_from_other_connection_dropped() -> None:
    manager = BrowserChannelManager()
    _, send = _collector()
    client = manager.register_client("u1", "ext-1", send)
    other = manager.register_client("u1", "ext-2", send)
    await manager.bind(client, tab_id=5, session_id="sess-1")
    sent, _ = _collector()
    task = asyncio.ensure_future(
        manager.send_command(user_id="u1", session_id="sess-1", action="click", args={})
    )
    await asyncio.sleep(0)
    command_id = next(iter(manager._pending))
    # 来自其他连接的回包被丢弃，Future 不被 resolve
    manager.resolve_result(other, command_id, {"ok": True, "data": {}, "error": None})
    assert not task.done()
    manager.resolve_result(client, command_id, {"ok": True, "data": {}, "error": None})
    assert (await task)["ok"] is True


@pytest.mark.asyncio
async def test_bind_takeover_removes_old_session_binding() -> None:
    manager = BrowserChannelManager()
    _, send = _collector()
    client = manager.register_client("u1", "ext-1", send)
    await manager.bind(client, tab_id=5, session_id="sess-1")
    await manager.bind(client, tab_id=5, session_id="sess-2")
    assert manager.status(user_id="u1", session_id="sess-1")["bound_tab"] is None
    assert manager.status(user_id="u1", session_id="sess-2")["bound_tab"]["tab_id"] == 5


@pytest.mark.asyncio
async def test_bind_takeover_cancels_inflight_and_notifies_old_client() -> None:
    """接管绑定时：旧绑定的 in-flight 命令以 binding_changed 失败，
    且 unbound 通知发到旧绑定所在的插件实例（而不是新实例）。"""
    manager = BrowserChannelManager()
    sent_old, send_old = _collector()
    sent_new, send_new = _collector()
    old_client = manager.register_client("u1", "ext-old", send_old)
    new_client = manager.register_client("u1", "ext-new", send_new)
    await manager.bind(old_client, tab_id=5, session_id="sess-1")

    task = asyncio.ensure_future(
        manager.send_command(user_id="u1", session_id="sess-1", action="click", args={})
    )
    await asyncio.sleep(0)
    # 同一会话被另一个插件实例上的 tab 接管
    await manager.bind(new_client, tab_id=9, session_id="sess-1")
    with pytest.raises(BrowserChannelError) as exc:
        await task
    assert exc.value.code == "binding_changed"
    assert {"type": "unbound", "tab_id": 5} in sent_old
    assert {"type": "unbound", "tab_id": 5} not in sent_new
    assert manager.status(user_id="u1", session_id="sess-1")["bound_tab"]["tab_id"] == 9


@pytest.mark.asyncio
async def test_bind_same_client_id_and_tab_id_does_not_cross_users() -> None:
    """client_id 由插件自报：另一个用户用相同 client_id + tab_id 绑定时，
    不得顶掉其他用户的绑定。"""
    manager = BrowserChannelManager()
    _, send = _collector()
    u1_client = manager.register_client("u1", "ext-same", send)
    u2_client = manager.register_client("u2", "ext-same", send)
    await manager.bind(u1_client, tab_id=5, session_id="sess-u1")
    await manager.bind(u2_client, tab_id=5, session_id="sess-u2")
    assert manager.status(user_id="u1", session_id="sess-u1")["bound_tab"]["tab_id"] == 5
    assert manager.status(user_id="u2", session_id="sess-u2")["bound_tab"]["tab_id"] == 5


@pytest.mark.asyncio
async def test_disconnect_with_same_client_id_does_not_cross_users() -> None:
    """断线清理同样不得跨用户：u2 的同名 client_id 断线，
    不影响 u1 的绑定与进行中命令。"""
    manager = BrowserChannelManager()
    _, send = _collector()
    u1_client = manager.register_client("u1", "ext-same", send)
    u2_client = manager.register_client("u2", "ext-same", send)
    await manager.bind(u1_client, tab_id=5, session_id="sess-u1")
    task = asyncio.ensure_future(
        manager.send_command(user_id="u1", session_id="sess-u1", action="click", args={})
    )
    await asyncio.sleep(0)
    manager.unregister_client(u2_client)
    assert not task.done()
    assert manager.status(user_id="u1", session_id="sess-u1")["bound_tab"]["tab_id"] == 5
    command_id = next(iter(manager._pending))
    manager.resolve_result(u1_client, command_id, {"ok": True, "data": {}, "error": None})
    assert (await task)["ok"] is True


@pytest.mark.asyncio
async def test_tab_closed_fails_inflight() -> None:
    manager = BrowserChannelManager()
    _, send = _collector()
    client = manager.register_client("u1", "ext-1", send)
    await manager.bind(client, tab_id=5, session_id="sess-1")
    task = asyncio.ensure_future(
        manager.send_command(user_id="u1", session_id="sess-1", action="click", args={})
    )
    await asyncio.sleep(0)
    manager.tab_closed(client, tab_id=5)
    with pytest.raises(BrowserChannelError) as exc:
        await task
    assert exc.value.code == "tab_closed"


# ---------------------------------------------------------------------------
# WebSocket + REST 集成测试
# ---------------------------------------------------------------------------


class _FakeEngine:
    """get_session 返回固定属主的会话。"""

    def __init__(self, owners: dict[str, str]) -> None:
        self._owners = owners

    def get_session(self, session_id: str):
        owner = self._owners.get(session_id)
        if owner is None:
            return None
        return SimpleNamespace(id=session_id, user_id=owner, shared=False)


@pytest.fixture()
def harness(tmp_path: Path, monkeypatch):
    from blade_agent.host.llm import config as llm_config

    monkeypatch.setattr(llm_config, "verify_tool_call", lambda *_args, **_kwargs: True)
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    app = create_app(workspace=workspace, skills_path=skills)
    client = TestClient(app)

    user = deps.get_user_db().ensure_casdoor_user("sub-browser", "browser-user")
    from blade_agent.server.auth_setup import get_auth
    from blade_auth_client import CasdoorClaims
    plaintext = get_auth()._pat.issue(CasdoorClaims(sub=user.id, preferred_username=user.username))
    deps.get_api_key_store().create_with_plaintext(user.id, "test", plaintext)
    engine = _FakeEngine({"sess-1": user.id, "sess-other": "someone-else"})
    monkeypatch.setattr(browser_routes, "get_engine", lambda: engine)
    return SimpleNamespace(client=client, user=user, key=plaintext)


def _auth_ws(ws, key: str, client_id: str = "ext-1") -> dict:
    ws.send_json({"type": "auth", "token": key, "client_id": client_id})
    return ws.receive_json()


class _FakeBrowserWebSocket:
    def __init__(
        self,
        *,
        receive_error: Exception | None = None,
        receive_messages: list[dict] | None = None,
        close_error: Exception | None = None,
        send_error: Exception | None = None,
    ) -> None:
        self.app = SimpleNamespace(state=SimpleNamespace(browser_manager=BrowserChannelManager()))
        self.accepted = False
        self.close_calls: list[dict] = []
        self.sent: list[dict] = []
        self._receive_error = receive_error
        self._receive_messages = list(receive_messages or [])
        self._close_error = close_error
        self._send_error = send_error

    async def accept(self) -> None:
        self.accepted = True

    async def receive_json(self) -> dict:
        if self._receive_error is not None:
            raise self._receive_error
        if self._receive_messages:
            return self._receive_messages.pop(0)
        raise WebSocketDisconnect(1006)

    async def close(self, **kwargs) -> None:
        self.close_calls.append(kwargs)
        if self._close_error is not None:
            raise self._close_error

    async def send_json(self, message: dict) -> None:
        self.sent.append(message)
        if self._send_error is not None:
            raise self._send_error


@pytest.mark.asyncio
async def test_ws_disconnect_before_auth_does_not_close_again() -> None:
    ws = _FakeBrowserWebSocket(
        receive_error=WebSocketDisconnect(1006),
        close_error=AssertionError("close should not be called after disconnect"),
    )

    await browser_routes.browser_ws(ws)

    assert ws.accepted is True
    assert ws.close_calls == []


@pytest.mark.asyncio
async def test_ws_auth_reject_ignores_transfer_data_task_close_error() -> None:
    ws = _FakeBrowserWebSocket(
        receive_messages=[{"type": "register", "bindings": []}],
        close_error=AttributeError(
            "'WebSocketProtocol' object has no attribute 'transfer_data_task'"
        ),
    )

    await browser_routes.browser_ws(ws)

    assert ws.close_calls == [
        {"code": browser_routes._WS_POLICY_VIOLATION, "reason": "auth required"}
    ]


@pytest.mark.asyncio
async def test_ws_disconnect_after_register_cleans_client(monkeypatch) -> None:
    user = SimpleNamespace(id="u1", username="browser-user")

    async def resolve_api_key_user(*args, **kwargs):
        return user, None

    monkeypatch.setattr(browser_routes, "resolve_api_key_user", resolve_api_key_user)
    monkeypatch.setattr(browser_routes, "get_api_key_store", lambda: object())
    monkeypatch.setattr(browser_routes, "get_user_db", lambda: object())
    ws = _FakeBrowserWebSocket(
        receive_messages=[
            {"type": "auth", "token": "sk-test", "client_id": "ext-1"},
        ],
        send_error=WebSocketDisconnect(1006),
    )

    await browser_routes.browser_ws(ws)

    assert ws.app.state.browser_manager.status(user_id="u1", session_id="sess-1")[
        "online"
    ] is False


def test_ws_rejects_invalid_token(harness) -> None:
    with pytest.raises(Exception):
        with harness.client.websocket_connect("/api/browser/ws") as ws:
            ws.send_json({"type": "auth", "token": "sk-blade-wrong", "client_id": "x"})
            ws.receive_json()


def test_ws_rejects_non_auth_first_message(harness) -> None:
    with pytest.raises(Exception):
        with harness.client.websocket_connect("/api/browser/ws") as ws:
            ws.send_json({"type": "register", "bindings": []})
            ws.receive_json()


def test_ws_auth_ok_and_status(harness) -> None:
    with harness.client.websocket_connect("/api/browser/ws") as ws:
        reply = _auth_ws(ws, harness.key)
        assert reply["type"] == "auth_ok"
        ws.send_json({"type": "bind", "tab_id": 7, "session_id": "sess-1"})
        assert ws.receive_json() == {"type": "bound", "tab_id": 7, "session_id": "sess-1"}
        ws.send_json({"type": "ping"})
        assert ws.receive_json() == {"type": "pong"}

        resp = harness.client.get(
            "/api/browser/status",
            params={"session_id": "sess-1"},
            headers={"Authorization": f"Bearer {harness.key}"},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["online"] is True
        assert body["bound_tab"]["tab_id"] == 7


def test_ws_register_restores_bindings_and_ack(harness) -> None:
    with harness.client.websocket_connect("/api/browser/ws") as ws:
        _auth_ws(ws, harness.key)
        ws.send_json({"type": "register", "bindings": [{"tab_id": 7, "session_id": "sess-1"}]})
        assert ws.receive_json() == {"type": "bound", "tab_id": 7, "session_id": "sess-1"}

        resp = harness.client.get(
            "/api/browser/status",
            params={"session_id": "sess-1"},
            headers={"Authorization": f"Bearer {harness.key}"},
        )
        assert resp.json()["bound_tab"]["tab_id"] == 7


def test_ws_bind_rejected_for_foreign_session(harness) -> None:
    with harness.client.websocket_connect("/api/browser/ws") as ws:
        _auth_ws(ws, harness.key)
        ws.send_json({"type": "bind", "tab_id": 7, "session_id": "sess-other"})
        ws.send_json({"type": "ping"})
        ws.receive_json()

        resp = harness.client.get(
            "/api/browser/status",
            params={"session_id": "sess-1"},
            headers={"Authorization": f"Bearer {harness.key}"},
        )
        assert resp.json()["bound_tab"] is None


@pytest.mark.asyncio
async def test_command_full_roundtrip_rest_handler(monkeypatch) -> None:
    """REST handler → manager → 模拟插件回包的全链路（单事件循环）。

    注：TestClient 给 REST 请求与 WebSocket 各开独立事件循环，无法在测试中
    跨两者完成同一条命令的等待/回包（生产环境 uvicorn 单循环无此问题），
    因此这里直接调用 handler 函数。WS 消息分发已由上面的集成测试覆盖。
    """
    manager = BrowserChannelManager()

    async def plugin_send(message: dict) -> None:
        if message["type"] == "execute":
            # 模拟插件异步执行后回包
            async def reply() -> None:
                manager.resolve_result(
                    client,
                    message["id"],
                    {"ok": True, "data": {"pageContent": "root"}, "error": None},
                )

            asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(reply()))

    client = manager.register_client("u1", "ext-1", plugin_send)
    await manager.bind(client, tab_id=7, session_id="sess-1")

    engine = _FakeEngine({"sess-1": "u1"})
    monkeypatch.setattr(browser_routes, "get_engine", lambda: engine)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(browser_manager=manager)))

    body = await browser_routes.post_browser_command(
        browser_routes.BrowserCommand(session_id="sess-1", action="read", args={}),
        request,
        user_id="u1",
    )
    assert body["ok"] is True
    assert body["data"]["pageContent"] == "root"


@pytest.mark.asyncio
async def test_select_command_is_allowed_by_rest_handler(monkeypatch) -> None:
    manager = BrowserChannelManager()
    sent: list[dict] = []

    async def plugin_send(message: dict) -> None:
        sent.append(message)
        if message["type"] == "execute":
            manager.resolve_result(
                client,
                message["id"],
                {
                    "ok": True,
                    "data": {"method": "native_select", "selected": "17:00"},
                    "error": None,
                },
            )

    client = manager.register_client("u1", "ext-1", plugin_send)
    await manager.bind(client, tab_id=7, session_id="sess-1")

    engine = _FakeEngine({"sess-1": "u1"})
    monkeypatch.setattr(browser_routes, "get_engine", lambda: engine)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(browser_manager=manager)))

    body = await browser_routes.post_browser_command(
        browser_routes.BrowserCommand(
            session_id="sess-1",
            action="select",
            args={"ref_id": "ref_60", "value": "17:00"},
        ),
        request,
        user_id="u1",
    )

    assert body["ok"] is True
    assert body["data"]["selected"] == "17:00"
    assert sent[0]["action"] == "select"


@pytest.mark.asyncio
async def test_evaluate_command_is_allowed_by_rest_handler(monkeypatch) -> None:
    manager = BrowserChannelManager()
    sent: list[dict] = []

    async def plugin_send(message: dict) -> None:
        sent.append(message)
        if message["type"] == "execute":
            manager.resolve_result(
                client,
                message["id"],
                {
                    "ok": True,
                    "data": {"result": "Example", "result_type": "string"},
                    "error": None,
                },
            )

    client = manager.register_client("u1", "ext-1", plugin_send)
    await manager.bind(client, tab_id=7, session_id="sess-1")
    monkeypatch.setattr(browser_routes, "get_engine", lambda: _FakeEngine({"sess-1": "u1"}))
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(browser_manager=manager)))

    body = await browser_routes.post_browser_command(
        browser_routes.BrowserCommand(
            session_id="sess-1",
            action="evaluate",
            args={"script": "return document.title"},
        ),
        request,
        user_id="u1",
    )

    assert body["data"] == {"result": "Example", "result_type": "string"}
    assert sent[0]["action"] == "evaluate"
    assert sent[0]["args"]["script"] == "return document.title"


@pytest.mark.asyncio
async def test_fill_command_is_allowed_by_rest_handler(monkeypatch) -> None:
    manager = BrowserChannelManager()
    sent: list[dict] = []

    async def plugin_send(message: dict) -> None:
        sent.append(message)
        if message["type"] == "execute":
            manager.resolve_result(
                client,
                message["id"],
                {
                    "ok": True,
                    "data": {"method": "value_fill", "filled_text_preview": "张三"},
                    "error": None,
                },
            )

    client = manager.register_client("u1", "ext-1", plugin_send)
    await manager.bind(client, tab_id=7, session_id="sess-1")

    engine = _FakeEngine({"sess-1": "u1"})
    monkeypatch.setattr(browser_routes, "get_engine", lambda: engine)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(browser_manager=manager)))

    body = await browser_routes.post_browser_command(
        browser_routes.BrowserCommand(
            session_id="sess-1",
            action="fill",
            args={"ref_id": "ref_60", "text": "张三"},
        ),
        request,
        user_id="u1",
    )

    assert body["ok"] is True
    assert body["data"]["filled_text_preview"] == "张三"
    assert sent[0]["action"] == "fill"


@pytest.mark.asyncio
async def test_choose_command_is_allowed_by_rest_handler(monkeypatch) -> None:
    manager = BrowserChannelManager()
    sent: list[dict] = []

    async def plugin_send(message: dict) -> None:
        sent.append(message)
        if message["type"] == "execute":
            manager.resolve_result(
                client,
                message["id"],
                {
                    "ok": True,
                    "data": {"method": "radio_choice", "selected": "是"},
                    "error": None,
                },
            )

    client = manager.register_client("u1", "ext-1", plugin_send)
    await manager.bind(client, tab_id=7, session_id="sess-1")

    engine = _FakeEngine({"sess-1": "u1"})
    monkeypatch.setattr(browser_routes, "get_engine", lambda: engine)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(browser_manager=manager)))

    body = await browser_routes.post_browser_command(
        browser_routes.BrowserCommand(
            session_id="sess-1",
            action="choose",
            args={"option": "是"},
        ),
        request,
        user_id="u1",
    )

    assert body["ok"] is True
    assert body["data"]["selected"] == "是"
    assert sent[0]["action"] == "choose"


@pytest.mark.asyncio
async def test_upload_command_is_allowed_by_rest_handler(monkeypatch) -> None:
    manager = BrowserChannelManager()
    sent: list[dict] = []

    async def plugin_send(message: dict) -> None:
        sent.append(message)
        if message["type"] == "execute":
            manager.resolve_result(
                client,
                message["id"],
                {
                    "ok": True,
                    "data": {
                        "method": "file_input_upload",
                        "uploaded": [{"name": "sample.txt", "size": 4}],
                    },
                    "error": None,
                },
            )

    client = manager.register_client("u1", "ext-1", plugin_send)
    await manager.bind(client, tab_id=7, session_id="sess-1")

    engine = _FakeEngine({"sess-1": "u1"})
    monkeypatch.setattr(browser_routes, "get_engine", lambda: engine)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(browser_manager=manager)))

    body = await browser_routes.post_browser_command(
        browser_routes.BrowserCommand(
            session_id="sess-1",
            action="upload",
            args={"ref_id": "ref_9", "path": r"C:\work\blade agent\sample.txt"},
        ),
        request,
        user_id="u1",
    )

    assert body["ok"] is True
    assert body["data"]["uploaded"][0]["name"] == "sample.txt"
    assert sent[0]["action"] == "upload"
    assert sent[0]["args"]["ref_id"] == "ref_9"


@pytest.mark.asyncio
async def test_drag_command_is_allowed_by_rest_handler(monkeypatch) -> None:
    manager = BrowserChannelManager()
    sent: list[dict] = []

    async def plugin_send(message: dict) -> None:
        sent.append(message)
        if message["type"] == "execute":
            manager.resolve_result(
                client,
                message["id"],
                {
                    "ok": True,
                    "data": {"success": True, "method": "mouse_drag"},
                    "error": None,
                },
            )

    client = manager.register_client("u1", "ext-1", plugin_send)
    await manager.bind(client, tab_id=7, session_id="sess-1")

    engine = _FakeEngine({"sess-1": "u1"})
    monkeypatch.setattr(browser_routes, "get_engine", lambda: engine)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(browser_manager=manager)))

    body = await browser_routes.post_browser_command(
        browser_routes.BrowserCommand(
            session_id="sess-1",
            action="drag",
            args={"handle_ref": "ref_10", "to_ref": "ref_20", "description": "拖动审批步骤"},
        ),
        request,
        user_id="u1",
    )

    assert body["ok"] is True
    assert body["data"]["method"] == "mouse_drag"
    assert sent[0]["action"] == "drag"
    assert sent[0]["args"]["description"] == "拖动审批步骤"


@pytest.mark.asyncio
async def test_intent_command_is_allowed_by_rest_handler(monkeypatch) -> None:
    manager = BrowserChannelManager()
    sent: list[dict] = []

    async def plugin_send(message: dict) -> None:
        sent.append(message)
        if message["type"] == "execute":
            manager.resolve_result(
                client,
                message["id"],
                {"ok": True, "data": {"success": True}, "error": None},
            )

    client = manager.register_client("u1", "ext-1", plugin_send)
    await manager.bind(client, tab_id=7, session_id="sess-1")

    engine = _FakeEngine({"sess-1": "u1"})
    monkeypatch.setattr(browser_routes, "get_engine", lambda: engine)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(browser_manager=manager)))

    body = await browser_routes.post_browser_command(
        browser_routes.BrowserCommand(
            session_id="sess-1",
            action="intent",
            args={"text": "截图查看当前页面"},
        ),
        request,
        user_id="u1",
    )

    assert body["ok"] is True
    assert sent[0]["action"] == "intent"
    assert sent[0]["args"]["text"] == "截图查看当前页面"


def test_command_offline_returns_503(harness) -> None:
    resp = harness.client.post(
        "/api/browser/command",
        json={"session_id": "sess-1", "action": "read", "args": {}},
        headers={"Authorization": f"Bearer {harness.key}"},
    )
    assert resp.status_code == 503
    assert resp.json()["detail"]["code"] == "extension_offline"


def test_command_rejects_foreign_session(harness) -> None:
    resp = harness.client.post(
        "/api/browser/command",
        json={"session_id": "sess-other", "action": "read", "args": {}},
        headers={"Authorization": f"Bearer {harness.key}"},
    )
    assert resp.status_code == 403


def test_extension_zip_download(harness) -> None:
    import io
    import zipfile

    resp = harness.client.get(
        "/api/browser/extension.zip",
        headers={"Authorization": f"Bearer {harness.key}"},
    )
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(resp.content)) as archive:
        names = archive.namelist()
    assert "blade-browser-extension/manifest.json" in names
    assert "blade-browser-extension/background.js" in names


def test_command_rejects_unknown_action(harness) -> None:
    resp = harness.client.post(
        "/api/browser/command",
        json={"session_id": "sess-1", "action": "hack", "args": {}},
        headers={"Authorization": f"Bearer {harness.key}"},
    )
    assert resp.status_code == 422
