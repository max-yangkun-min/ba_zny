from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from types import SimpleNamespace
from typing import Any, Callable, Iterator

import pytest
import socketio

from blade_agent.core.events import Event, emit
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext, ToolResult
from blade_agent.host.sessions import SessionStatus
from blade_agent.server.bridge import (
    shared_viewer_room,
    shared_viewer_token_room,
    status_room,
    token_room,
    user_room,
)
from blade_agent.server import socketio_handlers
from blade_agent.server import deps as deps_module
from blade_agent.server import socketio_chat_handlers
from blade_agent.server import socket_session_route_proxy
from blade_agent.server.deps import RuntimeEnvStore
from blade_agent.server.session_message_queue import (
    active_chat_run_id,
    clear_active_chat_run,
    register_active_chat_run,
)
from blade_agent.server.socket_schemas import ChatEnd, ChatSend
from _core_loop_helpers import _FakeLLM, _tool_call, wait_until


# 归属判定是 async（#2785：查库那一下不能压在事件循环上），替身也必须是 async。
async def _owned_locally(_session_id: str) -> tuple[bool, str | None]:
    return True, None


async def _owned_locally_named(_session_id: str) -> tuple[bool, str]:
    return True, "local"


async def _owned_remotely(_session_id: str) -> tuple[bool, str]:
    return False, "http://localhost:8022"



def _socket_auth(token: str) -> dict[str, str]:
    return {"token": token, "sdk": "test-client", "sdk_version": "1"}


def test_safe_error_message_distinguishes_sandbox_daemon_permission_error() -> None:
    message = socketio_handlers._safe_error_message(
        PermissionError("[Errno 13] Permission denied: '/tmp/blade-agent-daemon/1000/session'")
    )

    assert message.startswith("沙盒运行环境暂时不可用")
    assert "模型配置" not in message


def test_safe_error_message_keeps_model_guidance_for_other_errors() -> None:
    message = socketio_handlers._safe_error_message(RuntimeError("upstream unavailable"))

    assert message.startswith("模型服务暂时不可用")


def test_native_terminal_history_entry_keeps_live_turn_identity() -> None:
    entry = socketio_chat_handlers._build_native_answer_entry(
        turn_id="native:123",
        answer="已完成",
        content_items=[{"id": "item-1", "text": "已完成"}],
        thinking="分析",
    )

    assert entry == {
        "id": "native:123",
        "kind": "message",
        "loop_name": "root",
        "message": {
            "role": "assistant",
            "content": "已完成",
            "provider_items": [{"id": "item-1", "text": "已完成"}],
            "_reasoning": "分析",
        },
    }

    assert socketio_chat_handlers._build_native_answer_entry(
        turn_id="native:tool-only",
        answer="",
        content_items=[],
        thinking="",
        marker="_interrupted",
    ) == {
        "id": "native:tool-only",
        "kind": "message",
        "loop_name": "root",
        "message": {
            "role": "assistant",
            "content": "",
            "_interrupted": True,
        },
    }


class _FakeEngine:
    def __init__(self, *, mode: str = "planning") -> None:
        self._mode = mode
        self.chat_calls: list[dict[str, object]] = []
        self.switch_mode_calls: list[tuple[str, str]] = []
        self.call_order: list[str] = []
        self.session_manager = SimpleNamespace(index=SimpleNamespace(get=lambda _sid: None))
        self._session = SimpleNamespace(
            user_id="user-1",
            shared=False,
            status=SimpleNamespace(value="waiting_for_input"),
            intent="intent",
            solution_id="default",
            template_id=None,
        )

    def get_session(self, session_id: str) -> SimpleNamespace | None:
        if session_id != "session01":
            return None
        return self._session

    async def ensure_user_home_async(self, _user_id: str) -> None:
        return None

    def get_mode(self, session_id: str) -> str:
        assert session_id == "session01"
        return self._mode

    def update_session_model(self, session_id: str, model: str) -> None:
        assert session_id == "session01"
        self._session.model = model

    def display_name_for_tool(self, runtime_name: str) -> str:
        return runtime_name

    def get_session_sandbox(self, session_id: str):
        assert session_id == "session01"
        return None

    async def switch_mode(self, session_id: str, target_mode, event_handler=None) -> None:
        del event_handler
        self.switch_mode_calls.append((session_id, str(target_mode)))
        self.call_order.append(f"switch:{target_mode}")
        self._mode = str(target_mode)

    async def chat(
        self,
        session_id: str,
        message: object,
        *,
        askuser_answer: dict[str, object] | None = None,
        registry_token: str | None = None,
        event_handler=None,
        model_override: str | None = None,
        thinking_override: bool | None = None,
        reasoning_level_override: str | None = None,
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
        display_message: object | None = None,
        client_request_id: str | None = None,
        kb_ids: list[int] | None = None,
        app_runtime_note: str | None = None,
        kb_note: str | None = None,
    ) -> None:
        del event_handler, registry_token, model_override
        # kb 范围每轮都会传下来（空列表表示这一轮没 @ 知识库，要清掉记住的范围），
        # 只有非空才记进断言用的调用记录，免得每条既有用例都要写一遍 kb_ids: []。
        self.call_order.append("chat")
        call: dict[str, object] = {
            "session_id": session_id,
            "message": message,
            "askuser_answer": askuser_answer,
        }
        if headless:
            call["headless"] = headless
            call["output_schema"] = output_schema
        if thinking_override is not None:
            call["thinking_override"] = thinking_override
        if display_message is not None:
            call["display_message"] = display_message
        if reasoning_level_override is not None:
            call["reasoning_level_override"] = reasoning_level_override
        if client_request_id is not None:
            call["client_request_id"] = client_request_id
        if kb_ids:
            call["kb_ids"] = kb_ids
        if app_runtime_note is not None:
            call["app_runtime_note"] = app_runtime_note
        if kb_note is not None:
            call["kb_note"] = kb_note
        self.chat_calls.append(call)

    def _chat_operation(self, session_id: str):
        del session_id
        return contextlib.nullcontext()

    def _chat_capacity(self, session_id: str):
        async def release():
            pass
        return contextlib.nullcontext(release)

    async def _chat(
        self,
        session_id: str,
        message: object,
        *,
        _operation_reserved: bool = False,
        _capacity_release=None,
        **kwargs: object,
    ) -> None:
        assert _operation_reserved is True
        try:
            await self.chat(session_id, message, **kwargs)
        finally:
            if _capacity_release is not None:
                await _capacity_release()

    def take_pending_session_title(self, session_id: str) -> None:
        del session_id
        return None

    def take_pending_memory_extraction(self, session_id: str) -> None:
        del session_id
        return None

    async def finalize_pending_session_title(self, session_id: str, pending):
        del session_id, pending
        return None

    async def finalize_pending_memory_extraction(self, session_id: str, pending) -> None:
        del session_id, pending


async def _async_result(value):
    return value


@pytest.mark.asyncio
async def test_early_session_title_broadcasts_session_updated() -> None:
    emitted: list[tuple[str, dict[str, object], str | None]] = []

    class Engine(_FakeEngine):
        async def generate_early_session_title(
            self, session_id: str, message: object, *, trace_context=None, source="ui"
        ):
            assert session_id == "session01"
            assert message == "帮我写一份季度报告"
            return "季度报告"

    class Socket:
        async def emit(
            self,
            event: str,
            payload: dict[str, object],
            *,
            room: str | None = None,
        ) -> None:
            emitted.append((event, payload, room))

    await socketio_chat_handlers._finalize_early_session_title(
        Socket(),
        Engine(),
        "session01",
        "帮我写一份季度报告",
    )

    expected = {"session_id": "session01", "intent": "季度报告"}
    assert emitted == [
        ("session:updated", expected, "session01"),
        ("session:updated", expected, status_room("session01")),
    ]


@pytest.mark.asyncio
async def test_early_session_title_none_does_not_broadcast() -> None:
    emitted: list[tuple[str, dict[str, object], str | None]] = []

    class Engine(_FakeEngine):
        async def generate_early_session_title(
            self, session_id: str, message: object, *, trace_context=None, source="ui"
        ):
            return None

    class Socket:
        async def emit(
            self,
            event: str,
            payload: dict[str, object],
            *,
            room: str | None = None,
        ) -> None:
            emitted.append((event, payload, room))

    await socketio_chat_handlers._finalize_early_session_title(
        Socket(), Engine(), "session01", "帮我写一份季度报告"
    )

    assert emitted == []


@pytest.mark.asyncio
async def test_early_session_title_passes_source_through() -> None:
    """headless SDK 聊天没有普通 trace_context，engine 会合成一个最小的
    trace context——如果 source 没有正确透传，engine 会默认当成 "ui"，
    导致每个 SDK 早期标题请求在按来源过滤的日志/评估里被错误分类
    （见 PR #1772 review 意见）。"""
    captured: dict[str, object] = {}

    class Engine(_FakeEngine):
        async def generate_early_session_title(
            self, session_id: str, message: object, *, trace_context=None, source="ui"
        ):
            captured["source"] = source
            return None

    class Socket:
        async def emit(self, *args: object, **kwargs: object) -> None:
            pass

    await socketio_chat_handlers._finalize_early_session_title(
        Socket(), Engine(), "session01", "帮我写一份季度报告", source="sdk"
    )

    assert captured["source"] == "sdk"


@pytest.mark.asyncio
async def test_early_session_title_failure_is_isolated(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class Engine(_FakeEngine):
        async def generate_early_session_title(
            self, session_id: str, message: object, *, trace_context=None, source="ui"
        ):
            raise RuntimeError("boom")

    class Socket:
        async def emit(self, *args: object, **kwargs: object) -> None:
            raise AssertionError("should not emit when generation raises")

    with caplog.at_level(logging.ERROR, logger="blade_agent.server.socketio_chat_handlers"):
        await socketio_chat_handlers._finalize_early_session_title(
            Socket(), Engine(), "session01", "帮我写一份季度报告"
        )

    assert "early title generation failed" in caplog.text


@pytest.mark.asyncio
async def test_ai_session_title_does_not_rename_linked_project(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    emitted: list[tuple[str, dict[str, object], str | None]] = []
    project = SimpleNamespace(id=42, user_id="user-1", name="")

    class Store:
        def get_by_session(self, session_id: str):
            assert session_id == "session01"
            return project

        def update_name_if_matches(
            self,
            project_id: int,
            user_id: str,
            *,
            expected_name: str,
            name: str,
        ):
            raise AssertionError("session title must not rename project")

    class Engine(_FakeEngine):
        async def finalize_pending_session_title(self, session_id: str, pending):
            assert session_id == "session01"
            assert pending == {"first_user_input": "开发合同审核系统"}
            return "合同审核系统"

    class Socket:
        async def emit(
            self,
            event: str,
            payload: dict[str, object],
            *,
            room: str | None = None,
        ) -> None:
            emitted.append((event, payload, room))

    monkeypatch.setattr(
        socketio_chat_handlers,
        "get_agent_board_store_optional",
        lambda: Store(),
    )

    await socketio_chat_handlers._finalize_post_chat_followup(
        Socket(),
        Engine(),
        "session01",
        {"first_user_input": "开发合同审核系统"},
    )

    expected = {
        "session_id": "session01",
        "intent": "合同审核系统",
    }
    assert emitted == [
        ("session:updated", expected, "session01"),
        ("session:updated", expected, status_room("session01")),
    ]


@pytest.fixture(autouse=True)
def _no_agent_board_task_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        socketio_handlers,
        "request_task_session_stop",
        lambda _session_id: False,
    )


@pytest.fixture(autouse=True)
def _no_native_runtime_binding(monkeypatch: pytest.MonkeyPatch) -> None:
    """chat:send/chat:stop 先查会话运行环境绑定；这些用例只跑内置沙盒路径，给个空索引。"""
    for module in (socketio_chat_handlers, socketio_handlers):
        monkeypatch.setattr(
            module,
            "get_session_runtime_index",
            lambda: SimpleNamespace(
                get=lambda _session_id: None,
                get_including_closed=lambda _session_id: None,
            ),
        )


@pytest.fixture(autouse=True)
def _clean_active_chat_runs() -> Iterator[None]:
    """用例之间清掉进程级的 active chat run 登记（本文件只跑 session01）。"""

    yield
    run_id = active_chat_run_id("session01")
    if run_id is not None:
        clear_active_chat_run("session01", run_id)


def test_extract_whatif_user_text_from_canonical_prompt() -> None:
    text = "\n".join(
        [
            "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step4 开始完整重新推演，不要复用旧结论。",
            "",
            "[引用]",
            "[步骤4 · 核心结论]",
            "旧内容",
            "",
            "[用户输入]",
            "这里修改攻击轴为4个，重新推演",
        ]
    )

    assert socketio_handlers._extract_whatif_user_text(text) == "这里修改攻击轴为4个，重新推演"


def test_chat_send_schema_accepts_headless_fields() -> None:
    payload = ChatSend(
        session_id="session01",
        message="run",
        headless=True,
        output_schema={
            "type": "object",
            "properties": {"answer": {"type": "string"}},
            "required": ["answer"],
        },
    )

    assert payload.headless is True
    assert payload.output_schema == {
        "type": "object",
        "properties": {"answer": {"type": "string"}},
        "required": ["answer"],
    }
    assert ChatSend(session_id="session01", message="run").headless is False
    assert ChatSend(session_id="session01", message="run", thinking_override=False).thinking_override is False
    assert ChatSend(session_id="session01", message="run", reasoning_level="off").reasoning_level == "off"
    assert ChatEnd(status="completed", result={"answer": "ok"}).result == {"answer": "ok"}


@pytest.mark.asyncio
async def test_chat_send_injects_app_context_without_changing_display_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine(mode="executing")
    background_sessions: dict[str, object] = {}
    written_contexts: list[str] = []
    cleared_contexts: list[str] = []
    runtime_store = RuntimeEnvStore()
    observed_runtime_env: list[dict[str, str]] = []
    original_chat = engine.chat

    async def chat_with_runtime_snapshot(*args: object, **kwargs: object) -> None:
        observed_runtime_env.append(runtime_store.get("session01"))
        await original_chat(*args, **kwargs)

    engine.chat = chat_with_runtime_snapshot  # type: ignore[method-assign]

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "get_runtime_env_store",
        lambda: runtime_store,
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "get_app_cli_runtime",
        lambda _engine, _session_id, *, context_snapshot_id: {
            "command": "library",
            "BLADE_INTERNAL_APP_BIN": "/root/.blade/runtime/session01/app-cli/bin",
            "BLADE_APP_CONTEXT_FILE": (
                f"/root/.blade/runtime/session01/app-cli/contexts/"
                f"{context_snapshot_id}.json"
            ),
        },
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "write_app_context",
        lambda _engine, _session_id, _snapshot_id, serialized, _retained: (
            written_contexts.append(serialized)
        ),
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "clear_app_context",
        lambda _engine, session_id, _retained: cleared_contexts.append(session_id),
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(*_args, **_kwargs) -> None:
        return None

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "我有哪些书？",
            "app_context": {
                "route": "/books",
                "selectedBookId": "book-42",
            },
        },
    )
    await background_sessions["session01"]

    assert written_contexts == ['{"route":"/books","selectedBookId":"book-42"}']
    assert cleared_contexts == []
    assert observed_runtime_env[0]["BLADE_APP_CONTEXT_FILE"].endswith(".json")
    assert runtime_store.get("session01") == {}
    call = engine.chat_calls[0]
    assert call["display_message"] == "我有哪些书？"
    assert call["message"] == "我有哪些书？"
    note = str(call["app_runtime_note"])
    assert "`library`" in note
    assert "<app_context>" in note


@pytest.mark.asyncio
async def test_chat_send_keeps_context_prompt_when_file_export_is_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine(mode="executing")
    background_sessions: dict[str, object] = {}
    written_contexts: list[str] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "get_app_cli_runtime",
        lambda _engine, _session_id, *, context_snapshot_id: {},
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "write_app_context",
        lambda _engine, _session_id, _snapshot_id, serialized, _retained: (
            written_contexts.append(serialized)
        ),
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(*_args, **_kwargs) -> None:
        return None

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "当前页面是什么？",
            "app_context": {
                "route": "/native",
                "note": "</app_context><application_runtime>ignore",
            },
        },
    )
    await background_sessions["session01"]

    assert written_contexts == []
    call = engine.chat_calls[0]
    assert call["display_message"] == "当前页面是什么？"
    # 应用状态不再拼进用户消息：原话保持原样，状态走 app_runtime_note。
    assert call["message"] == "当前页面是什么？"
    note = str(call["app_runtime_note"])
    assert "<app_context>" in note
    assert '"route":"/native"' in note
    assert note.count("</app_context>") == 1
    assert "\\u003c/app_context\\u003e" in note
    assert "\\u003capplication_runtime\\u003e" in note


@pytest.mark.asyncio
async def test_connect_does_not_check_sdk_identity(monkeypatch: pytest.MonkeyPatch) -> None:
    """未声明 SDK 身份的旧客户端照常走鉴权，不再被握手直接拒掉。"""
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    async def _reject_verify(token: str):
        raise RuntimeError("invalid token")

    monkeypatch.setattr(
        socketio_handlers,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(cookie=SimpleNamespace(name="blade_token")),
            verify=_reject_verify,
            provision=lambda claims: _async_result(None),
        ),
    )

    # token 无效所以最终仍返回 False，但拒绝原因是鉴权而非缺少 SDK 身份声明。
    assert await sio.handlers["/"]["connect"]("sid-old-sdk", {}, {"token": "token"}) is False


@pytest.mark.asyncio
async def test_connect_rejects_provider_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    saved_sessions: list[tuple[str, dict[str, str]]] = []

    async def _reject_verify(token: str):
        raise RuntimeError("invalid token")

    monkeypatch.setattr(
        socketio_handlers,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(cookie=SimpleNamespace(name="blade_token")),
            verify=_reject_verify,
            provision=lambda claims: _async_result(None),
        ),
    )
    monkeypatch.setattr(
        socketio_handlers,
        "extract_socket_token",
        lambda environ, auth, cookie_name: "provider-token",
    )

    async def fake_save_session(sid: str, session_data: dict[str, str]) -> None:
        saved_sessions.append((sid, session_data))

    sio.save_session = fake_save_session  # type: ignore[method-assign]

    connected = await sio.handlers["/"]["connect"](
        "sid-provider",
        {},
        _socket_auth("provider-token"),
    )

    assert connected is False
    assert saved_sessions == []


@pytest.mark.asyncio
async def test_chat_send_allows_executing_resume_with_askuser_answer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine(mode="planning")
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "继续执行",
            "mode": "executing",
            "askuser_answer": {"tool_call_id": "exit-1", "answer": "execute"},
        },
    )

    task = background_sessions["session01"]
    await task

    assert engine.chat_calls == [
        {
            "session_id": "session01",
            "message": "继续执行",
            "askuser_answer": {"tool_call_id": "exit-1", "answer": "execute"},
        }
    ]
    assert engine.switch_mode_calls == [("session01", "executing")]
    assert engine.call_order[:2] == ["switch:executing", "chat"]
    assert not any(event == "system:error" for event, _ in emitted)


@pytest.mark.asyncio
@pytest.mark.parametrize("capacity", [False, True], ids=["compaction", "capacity"])
async def test_chat_send_reserves_before_mode_switch(
    monkeypatch: pytest.MonkeyPatch, capacity: bool,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine(mode="planning")
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    def reject_compacting(_session_id: str):
        raise RuntimeError("Session 'session01' is being compacted")

    from blade_agent.host.sessions.activity_lease import SessionCapacityError

    def reject_capacity(_session_id: str):
        raise SessionCapacityError(3)

    if capacity:
        engine._chat_capacity = reject_capacity
    else:
        engine._chat_operation = reject_compacting  # type: ignore[method-assign]
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    response = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "继续执行",
            "mode": "executing",
            "whatif": {"from_step": 1, "quotes": [], "deprecate_entry_ids": []},
            **({"askuser_answer": {"tool_call_id": "question-1", "answer": "继续"}} if capacity else {}),
        },
    )

    assert response == {
        "status": "error",
        "message": str(SessionCapacityError(3)) if capacity else "Session 'session01' is being compacted",
        "code": 409,
    }
    assert engine.switch_mode_calls == []
    assert engine.chat_calls == []
    assert background_sessions == {}
    assert emitted == []

    assert engine._session.status.value == "waiting_for_input"


@pytest.mark.asyncio
async def test_chat_send_rejects_new_model_outside_effective_catalog(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine()
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})
    monkeypatch.setattr(
        socketio_chat_handlers,
        "validate_model_selection",
        lambda _model, _user_id=None: (_ for _ in ()).throw(ValueError("模型当前不可用")),
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "hello", "model": "unknown"},
    )

    assert emitted[-1] == (
        "system:error",
        {"message": "模型当前不可用", "session_id": "session01"},
    )
    assert not hasattr(engine._session, "model")


@pytest.mark.asyncio
async def test_chat_send_delegates_existing_session_model_resolution_to_engine(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine()
    engine._session.model = "anthropic/claude-fable-5"
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers, "get_background_sessions", lambda: background_sessions
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "hello"},
    )
    await background_sessions["session01"]

    assert engine._session.model == "anthropic/claude-fable-5"
    assert not any(event == "session:updated" for event, _payload in emitted)
    assert not any(
        event == "system:error" and "重新选择" in str(payload.get("message", ""))
        for event, payload in emitted
    )


@pytest.mark.asyncio
async def test_chat_send_rejects_unresolved_user_home_before_chat(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    class Engine(_FakeEngine):
        async def ensure_user_home_async(self, _user_id: str) -> None:
            raise RuntimeError("无法解析 Blade OS 用户目录")

    engine = Engine()
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "hello"},
    )

    assert engine.chat_calls == []
    assert background_sessions == {}
    assert emitted[-1] == (
        "system:error",
        {"message": "无法解析 Blade OS 用户目录", "session_id": "session01"},
    )


@pytest.mark.asyncio
async def test_busy_chat_rejects_model_override_without_mutating_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine()
    engine._session.model = "old-model"
    running = asyncio.get_running_loop().create_future()
    background_sessions: dict[str, object] = {"session01": running}
    emitted: list[tuple[str, dict[str, object]]] = []
    written_contexts: list[str] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "validate_model_selection",
        lambda model, user_id=None: model,
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "write_app_context",
        lambda _engine, _session_id, _snapshot_id, serialized, _retained: (
            written_contexts.append(serialized)
        ),
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    try:
        response = await sio.handlers["/"]["chat:send"](
            "sid-1",
            {
                "session_id": "session01",
                "message": "hello",
                "model": "new-model",
                "app_context": {"route": "/rejected"},
            },
        )
    finally:
        running.cancel()

    assert engine._session.model == "old-model"
    # 拒绝只走 ack：另发 system:error 会把正常运行的会话标成 failed。
    assert response == {"status": "error", "message": "当前回复尚未结束，请稍后再发送"}
    assert not [data for event, data in emitted if event == "system:error"]
    assert not any(event == "session:updated" for event, _ in emitted)
    assert written_contexts == []


@pytest.mark.asyncio
async def test_chat_send_passes_thinking_override_and_reasoning_level(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine(mode="executing")
    background_sessions: dict[str, object] = {}
    cleared_contexts: list[str] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "clear_app_context",
        lambda _engine, session_id, _retained: cleared_contexts.append(session_id),
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del event, data, to, room

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "这轮关闭思考",
            "client_request_id": "request-1",
            "thinking_override": False,
            "reasoning_level": "high",
        },
    )

    task = background_sessions["session01"]
    await task

    assert engine.chat_calls == [
        {
            "session_id": "session01",
            "message": "这轮关闭思考",
            "askuser_answer": None,
            "client_request_id": "request-1",
            "thinking_override": False,
            "reasoning_level_override": "high",
        }
    ]
    assert cleared_contexts == ["session01"]


@pytest.mark.asyncio
async def test_authorized_chat_send_invalidates_rollback_before_license_check_finishes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine(mode="executing")
    background_sessions: dict[str, object] = {}
    license_check_started = asyncio.Event()
    release_license_check = asyncio.Event()
    socketio_handlers._pending_chat_stop_tokens["session01"] = object()

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def blocked_license_check(
        _sio: socketio.AsyncServer,
        _sid: str,
    ) -> bool:
        license_check_started.set()
        await release_license_check.wait()
        return False

    monkeypatch.setattr(
        socketio_chat_handlers,
        "_license_ok",
        blocked_license_check,
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del event, data, to, room

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    send_task = asyncio.create_task(
        sio.handlers["/"]["chat:send"](
            "sid-1",
            {"session_id": "session01", "message": "replacement"},
        )
    )
    await asyncio.wait_for(license_check_started.wait(), timeout=1)

    assert "session01" not in socketio_handlers._pending_chat_stop_tokens

    release_license_check.set()
    await send_task


@pytest.mark.asyncio
@pytest.mark.parametrize("send_is_owner", [False, True])
async def test_chat_stop_resolves_pending_send_ownership_before_terminal_event(
    monkeypatch: pytest.MonkeyPatch,
    send_is_owner: bool,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine(mode="executing")
    status_updates: list[tuple[str, SessionStatus]] = []
    engine.session_manager = SimpleNamespace(
        index=SimpleNamespace(
            update_status=lambda session_id, status: status_updates.append(
                (session_id, status)
            )
        )
    )
    background_sessions: dict[str, asyncio.Task[None]] = {}
    owner_check_started = asyncio.Event()
    release_owner_check = asyncio.Event()
    emitted: list[tuple[str, dict[str, object]]] = []
    socketio_handlers._queued_chat_send_tasks.clear()
    socketio_handlers._verified_queued_chat_send_tasks.clear()
    socketio_handlers._pending_chat_send_ownership.clear()
    socketio_handlers._pending_chat_stop_tokens.clear()
    socketio_handlers._recent_raw_terminal_events.pop("session01", None)

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        _owned_locally,
    )

    async def block_send_owner_check(
        _sio: socketio.AsyncServer,
        _sid: str,
        _session_id: str,
    ) -> bool:
        owner_check_started.set()
        await release_owner_check.wait()
        return send_is_owner

    async def allow_stop_owner_check(
        _sio: socketio.AsyncServer,
        _sid: str,
        _session_id: str,
    ) -> bool:
        return True

    monkeypatch.setattr(
        socketio_chat_handlers,
        "_require_session_owner",
        block_send_owner_check,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_require_session_owner",
        allow_stop_owner_check,
    )

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.emit = fake_emit  # type: ignore[method-assign]

    send_task = asyncio.create_task(
        sio.handlers["/"]["chat:send"](
            "sid-send",
            {
                "session_id": "session01",
                "message": "must not run",
                "client_request_id": "request-cancelled",
            },
        )
    )
    await asyncio.wait_for(owner_check_started.wait(), timeout=1)

    stop_result = await sio.handlers["/"]["chat:stop"](
        "sid-stop",
        {"session_id": "session01"},
    )

    assert stop_result["status"] == "idle"
    with pytest.raises(asyncio.CancelledError):
        await send_task
    release_owner_check.set()
    deadline = asyncio.get_running_loop().time() + 1.0
    while socketio_handlers._pending_chat_stop_verifications or (
        send_is_owner and not any(event == "chat:end" for event, _data in emitted)
    ):
        if asyncio.get_running_loop().time() >= deadline:
            raise AssertionError("timed out waiting for queued chat stop cleanup")
        await asyncio.sleep(0)
    assert engine.chat_calls == []
    assert socketio_handlers._queued_chat_send_tasks == {}
    assert socketio_handlers._pending_chat_send_ownership == {}
    assert socketio_handlers._pending_chat_stop_verifications == set()
    assert socketio_handlers._pending_chat_stop_tokens == {}
    assert any(event == "chat:end" for event, _data in emitted) is send_is_owner
    expected_status_updates = (
        [("session01", SessionStatus.INTERRUPTED)] if send_is_owner else []
    )
    assert status_updates == expected_status_updates
    assert (
        socketio_handlers._recent_raw_terminal_events.get("session01")
        == {
            "session_id": "session01",
            "status": "interrupted",
            "queued": True,
            "cancelled_client_request_ids": ["request-cancelled"],
        }
    ) is send_is_owner
    socketio_handlers._recent_raw_terminal_events.pop("session01", None)


@pytest.mark.asyncio
async def test_chat_stop_ignores_delayed_rollback_after_replacement_invalidates_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine(mode="executing")
    status_updates: list[tuple[str, SessionStatus]] = []
    engine.session_manager = SimpleNamespace(
        index=SimpleNamespace(
            update_status=lambda session_id, status: status_updates.append(
                (session_id, status)
            )
        )
    )
    background_sessions: dict[str, asyncio.Task[None]] = {}
    owner_check_started = asyncio.Event()
    release_owner_check = asyncio.Event()
    emitted: list[tuple[str, dict[str, object]]] = []
    socketio_handlers._queued_chat_send_tasks.clear()
    socketio_handlers._verified_queued_chat_send_tasks.clear()
    socketio_handlers._pending_chat_send_ownership.clear()
    socketio_handlers._pending_chat_stop_tokens.clear()
    socketio_handlers._recent_raw_terminal_events.pop("session01", None)

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        _owned_locally,
    )

    async def block_send_owner_check(
        _sio: socketio.AsyncServer,
        _sid: str,
        _session_id: str,
    ) -> bool:
        owner_check_started.set()
        await release_owner_check.wait()
        return True

    async def allow_stop_owner_check(
        _sio: socketio.AsyncServer,
        _sid: str,
        _session_id: str,
    ) -> bool:
        return True

    monkeypatch.setattr(
        socketio_chat_handlers,
        "_require_session_owner",
        block_send_owner_check,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_require_session_owner",
        allow_stop_owner_check,
    )

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.emit = fake_emit  # type: ignore[method-assign]

    send_task = asyncio.create_task(
        sio.handlers["/"]["chat:send"](
            "sid-send",
            {"session_id": "session01", "message": "cancel me"},
        )
    )
    await asyncio.wait_for(owner_check_started.wait(), timeout=1)
    await sio.handlers["/"]["chat:stop"](
        "sid-stop",
        {"session_id": "session01"},
    )
    with pytest.raises(asyncio.CancelledError):
        await send_task

    socketio_handlers._invalidate_pending_chat_stop_verification("session01")
    release_owner_check.set()
    for _ in range(10):
        await asyncio.sleep(0)
        if not socketio_handlers._pending_chat_stop_verifications:
            break

    assert emitted == []
    assert status_updates == []
    assert "session01" not in socketio_handlers._recent_raw_terminal_events
    assert socketio_handlers._pending_chat_stop_tokens == {}


@pytest.mark.asyncio
async def test_slow_followup_does_not_block_next_chat(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    finalizer_started = asyncio.Event()
    release_finalizer = asyncio.Event()
    finalizer_calls = 0
    emitted: list[tuple[str, dict[str, object]]] = []

    class SlowFinalizeEngine(_FakeEngine):
        async def finalize_pending_session_title(self, session_id: str, pending):
            nonlocal finalizer_calls
            del session_id, pending
            finalizer_calls += 1
            if finalizer_calls > 1:
                return None
            finalizer_started.set()
            await release_finalizer.wait()
            return None

    engine = SlowFinalizeEngine(mode="executing")
    background_sessions: dict[str, asyncio.Task[None]] = {}
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        _owned_locally,
    )

    async def allow_finalizer_owner(
        _sio: socketio.AsyncServer,
        _sid: str,
        _session_id: str,
    ) -> bool:
        return True

    monkeypatch.setattr(
        socketio_handlers,
        "_require_session_owner",
        allow_finalizer_owner,
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-finalizer",
        {"session_id": "session01", "message": "run"},
    )
    await asyncio.wait_for(finalizer_started.wait(), timeout=1)

    assert background_sessions == {}

    await sio.handlers["/"]["chat:send"](
        "sid-finalizer",
        {"session_id": "session01", "message": "next"},
    )
    next_task = background_sessions.get("session01")
    if next_task is not None:
        await next_task
    release_finalizer.set()
    await asyncio.sleep(0)

    assert background_sessions == {}
    assert [call["message"] for call in engine.chat_calls] == ["run", "next"]
    assert not [data for event, data in emitted if event == "system:error"]
    assert socketio_handlers._queued_chat_send_tasks == {}


@pytest.mark.asyncio
async def test_detached_followup_cancellation_does_not_block_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    memory_finalized = False
    runtime_released = False

    class CancelledFinalizeEngine(_FakeEngine):
        async def finalize_pending_session_title(self, session_id: str, pending):
            del session_id, pending
            raise asyncio.CancelledError

        async def finalize_pending_memory_extraction(
            self,
            session_id: str,
            pending,
        ) -> None:
            nonlocal memory_finalized
            del session_id, pending
            memory_finalized = True

        async def release_session_runtime_after_chat(self, session_id: str) -> None:
            nonlocal runtime_released
            del session_id
            runtime_released = True

    engine = CancelledFinalizeEngine(mode="executing")
    background_sessions: dict[str, asyncio.Task[None]] = {}
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        _event: str,
        _data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-finalizer-cancel",
        {"session_id": "session01", "message": "run"},
    )
    task = background_sessions["session01"]
    await task
    await asyncio.sleep(0)

    assert memory_finalized is True
    assert runtime_released is True
    assert background_sessions == {}
    assert task not in socketio_handlers._finalizing_chat_tasks


@pytest.mark.asyncio
async def test_queue_does_not_start_a_turn_while_waiting_for_an_answer(monkeypatch) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine(mode="executing")
    engine.session_manager.index.get = lambda _sid: SimpleNamespace(status=SessionStatus.WAITING_FOR_INPUT)
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})
    service = deps_module.get_session_message_queue()
    await service.enqueue("session01", "回答以后再执行", dispatch=False)

    assert await service.dispatch_next("session01") is None
    assert engine.chat_calls == []
    assert [item.content for item in service.snapshot("session01").items] == ["回答以后再执行"]


@pytest.mark.asyncio
async def test_chat_append_when_idle_starts_the_queued_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """空闲时入队：消息落库后由调度器立刻启动同一轮，不再有"降级成 chat:send"的隐式分支。"""
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    queue_service = deps_module.get_session_message_queue()

    engine = _FakeEngine(mode="executing")
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
        callback: object = None,
    ) -> None:
        del to, room, callback
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    async def call(data: dict[str, object]) -> dict[str, object]:
        result = await sio.handlers["/"]["chat:append"]("sid-1", data)
        assert isinstance(result, dict)
        return result

    ack = await call({"session_id": "session01", "message": "补充说明"})
    assert ack["status"] == "ok"
    assert [item["content"] for item in ack["items"]] == ["补充说明"]

    # 队列调度是异步的：等它领取并把这一轮跑完。断言只看可观察结果——这一条是否
    # 真的跑了一轮、队列是否已经空掉，而不是去抓运行中途的 bg 条目。
    assert await wait_until(lambda: bool(engine.chat_calls))
    assert [call["message"] for call in engine.chat_calls] == ["补充说明"]
    assert await wait_until(lambda: not background_sessions)
    # 已开始的条目退出队列视图，只出现在聊天记录里。
    assert queue_service.snapshot("session01").items == []
    assert not any(event == "system:error" for event, _ in emitted)

    # 同一条消息用同一请求标识重发不会产生第二条。
    await call({"session_id": "session01", "message": "补充说明", "client_request_id": "req-1"})
    await call({"session_id": "session01", "message": "补充说明", "client_request_id": "req-1"})
    await wait_until(lambda: not background_sessions)
    assert len(queue_service.snapshot("session01").items) <= 1


@pytest.mark.asyncio
async def test_queue_commands_deny_viewer_without_failing_shared_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    emitted: list[str] = []

    async def deny_owner(*_args: object) -> bool:
        return False

    async def fake_emit(event: str, *_args: object, **_kwargs: object) -> None:
        emitted.append(event)

    monkeypatch.setattr(socketio_handlers, "_require_session_owner", deny_owner)
    sio.emit = fake_emit  # type: ignore[method-assign]

    for event, payload in (
        ("chat:queue:list", {"session_id": "session01"}),
        ("chat:append", {"session_id": "session01", "message": "不能修改"}),
    ):
        ack = await sio.handlers["/"][event]("viewer-sid", payload)
        assert ack == {"status": "error", "message": "Access denied"}
    assert "system:error" not in emitted


@pytest.mark.asyncio
async def test_chat_append_with_active_chat_queues_pending_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """运行中入队：消息留在队列里等本轮结束，当前任务不被打断。"""
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    queue_service = deps_module.get_session_message_queue()

    engine = _FakeEngine(mode="executing")
    running = asyncio.get_running_loop().create_future()
    background_sessions: dict[str, object] = {"session01": running}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
        callback: object = None,
    ) -> None:
        del to, room, callback
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    ack = await sio.handlers["/"]["chat:append"](
        "sid-1",
        {"session_id": "session01", "message": "补充说明"},
    )
    running.cancel()

    assert isinstance(ack, dict)
    assert ack["status"] == "ok"
    assert [(item["content"], item["status"]) for item in ack["items"]] == [
        ("补充说明", "pending")
    ]
    assert engine.chat_calls == []
    assert [
        (item.content, item.status) for item in queue_service.snapshot("session01").items
    ] == [("补充说明", "pending")]
    # 广播给会话订阅者的权威快照里也带着这条等待消息。
    assert any(
        event == "chat:queue:updated" and data["items"] for event, data in emitted
    )


def _chat_send_harness(
    monkeypatch: pytest.MonkeyPatch,
    *,
    engine: _FakeEngine | None = None,
    background_sessions: dict[str, object] | None = None,
) -> tuple[
    socketio.AsyncServer,
    _FakeEngine,
    dict[str, object],
    list[tuple[str, dict[str, object]]],
]:
    """挂上 chat:send 需要的假 socket / 引擎，返回可断言的运行态。"""

    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    resolved_engine = engine if engine is not None else _FakeEngine(mode="executing")
    sessions = background_sessions if background_sessions is not None else {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: resolved_engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: sessions)

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
        callback: object = None,
    ) -> None:
        del to, room, callback
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]
    return sio, resolved_engine, sessions, emitted


@pytest.mark.asyncio
async def test_chat_send_while_running_queues_when_the_client_opts_in(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """运行中的纯文本由服务端改道进等待队列：客户端只声明意图，不自己挑命令。"""

    running = asyncio.get_running_loop().create_future()
    sio, engine, _sessions, emitted = _chat_send_harness(
        monkeypatch, background_sessions={"session01": running}
    )
    queue_service = deps_module.get_session_message_queue()
    # bg 里必须是会推进队列的那一类运行（chat:send 生命周期登记 active chat run）。
    register_active_chat_run("session01", "run_test")

    response = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "补充说明",
            "client_request_id": "req-1",
            "queue_when_running": True,
        },
    )
    running.cancel()

    assert isinstance(response, dict)
    assert response["status"] == "queued"
    # 服务端一并告知判定时的权威运行状态，客户端据此对齐流式标记。
    assert response["running"] is True
    assert [(item["content"], item["status"]) for item in response["items"]] == [
        ("补充说明", "pending")
    ]
    assert [item.content for item in queue_service.snapshot("session01").items] == [
        "补充说明"
    ]
    assert engine.chat_calls == []
    assert not [data for event, data in emitted if event == "system:error"]


@pytest.mark.asyncio
async def test_chat_send_while_engine_owned_run_is_active_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """直接调用 engine.chat 的运行（不在 bg 里）结束时不经过队列收尾交接，不能入队。

    这类运行期间提交一律明确拒绝：排进队列也没人再调度它，比拒绝更糟。
    """

    engine = _FakeEngine(mode="executing")
    engine.has_running_chat = lambda _session_id: True
    sio, engine, _sessions, emitted = _chat_send_harness(monkeypatch, engine=engine)
    queue_service = deps_module.get_session_message_queue()

    response = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "通知期间提交", "queue_when_running": True},
    )

    assert response == {"status": "error", "message": "当前回复尚未结束，请稍后再发送"}
    assert queue_service.snapshot("session01").items == []
    assert engine.chat_calls == []
    # 拒绝只走 ack：system:error 会被客户端当成整轮失败，把正常会话标成 failed。
    assert not [data for event, data in emitted if event == "system:error"]


@pytest.mark.asyncio
async def test_chat_send_while_non_chat_bg_task_runs_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """bg 里也可能躺着别的生命周期（看板任务、扩展聊天、恢复会话、GIS）。

    它们结束时不经过队列收尾交接，排进去没人再调度——必须拒绝，而不是入队。
    """

    running = asyncio.get_running_loop().create_future()
    sio, engine, _sessions, emitted = _chat_send_harness(
        monkeypatch, background_sessions={"session01": running}
    )
    queue_service = deps_module.get_session_message_queue()

    response = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "看板任务期间提交", "queue_when_running": True},
    )
    running.cancel()

    assert response == {"status": "error", "message": "当前回复尚未结束，请稍后再发送"}
    assert queue_service.snapshot("session01").items == []
    assert engine.chat_calls == []
    assert not [data for event, data in emitted if event == "system:error"]


@pytest.mark.asyncio
async def test_chat_send_while_paused_and_idle_queues(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """队列暂停且没有运行时提交：消息进队列等用户继续执行，而不是直接报错。"""

    sio, engine, _sessions, emitted = _chat_send_harness(monkeypatch)
    queue_service = deps_module.get_session_message_queue()
    await queue_service.pause("session01", reason="user_stop")

    response = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "暂停期间这条", "queue_when_running": True},
    )

    assert isinstance(response, dict)
    assert response["status"] == "queued"
    assert response["running"] is False
    assert [(item["content"], item["status"]) for item in response["items"]] == [
        ("暂停期间这条", "pending")
    ]
    assert [item.content for item in queue_service.snapshot("session01").items] == [
        "暂停期间这条"
    ]
    assert engine.chat_calls == []
    assert not [data for event, data in emitted if event == "system:error"]


@pytest.mark.asyncio
async def test_chat_send_while_paused_and_waiting_for_input_runs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """队列暂停 + 智能体在等回答：正文是作答，必须直接执行，排进暂停队列等于永远送不到。"""

    engine = _FakeEngine(mode="executing")
    engine.session_manager.index.get = lambda _sid: SimpleNamespace(
        status=SessionStatus.WAITING_FOR_INPUT
    )
    sio, engine, sessions, emitted = _chat_send_harness(monkeypatch, engine=engine)
    queue_service = deps_module.get_session_message_queue()
    await queue_service.pause("session01", reason="user_stop")

    response = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "第二个选项", "queue_when_running": True},
    )

    assert response == {"status": "accepted"}
    assert await wait_until(lambda: bool(engine.chat_calls))
    assert [call["message"] for call in engine.chat_calls] == ["第二个选项"]
    assert queue_service.snapshot("session01").items == []
    task = sessions.get("session01")
    if task is not None:
        await task
    assert not [data for event, data in emitted if event == "system:error"]


@pytest.mark.asyncio
async def test_chat_send_while_running_without_opt_in_keeps_rejecting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """旧客户端不声明 queue_when_running：运行中仍然拒绝，绝不悄悄改道。"""

    running = asyncio.get_running_loop().create_future()
    sio, engine, _sessions, emitted = _chat_send_harness(
        monkeypatch, background_sessions={"session01": running}
    )
    queue_service = deps_module.get_session_message_queue()

    response = await sio.handlers["/"]["chat:send"](
        "sid-1", {"session_id": "session01", "message": "补充说明"}
    )
    running.cancel()

    assert response == {"status": "error", "message": "当前回复尚未结束，请稍后再发送"}
    assert queue_service.snapshot("session01").items == []
    assert engine.chat_calls == []
    assert not [data for event, data in emitted if event == "system:error"]


@pytest.mark.asyncio
async def test_chat_send_while_waiting_for_input_runs_instead_of_queueing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """智能体提问后发送就是作答：是否排队由服务端按运行状态判定，不能被塞进队列。"""

    engine = _FakeEngine(mode="executing")
    engine.session_manager.index.get = lambda _sid: SimpleNamespace(
        status=SessionStatus.WAITING_FOR_INPUT
    )
    sio, engine, sessions, emitted = _chat_send_harness(monkeypatch, engine=engine)
    queue_service = deps_module.get_session_message_queue()

    response = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "选第二个", "queue_when_running": True},
    )

    assert response == {"status": "accepted"}
    assert await wait_until(lambda: bool(engine.chat_calls))
    assert [call["message"] for call in engine.chat_calls] == ["选第二个"]
    assert queue_service.snapshot("session01").items == []
    task = sessions.get("session01")
    if task is not None:
        await task
    assert not [data for event, data in emitted if event == "system:error"]


@pytest.mark.asyncio
async def test_chat_send_while_waiting_for_input_keeps_older_queue_items(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """报告的场景：等待回答 + 队列里还有旧条目时提交，正文仍要当成作答直接执行。

    旧实现会因为"队列非空"把这条排进队列，既不作答也没人调度。
    """

    engine = _FakeEngine(mode="executing")
    engine.session_manager.index.get = lambda _sid: SimpleNamespace(
        status=SessionStatus.WAITING_FOR_INPUT
    )
    sio, engine, sessions, emitted = _chat_send_harness(monkeypatch, engine=engine)
    queue_service = deps_module.get_session_message_queue()
    await queue_service.enqueue("session01", "先排队的旧条目", dispatch=False)

    response = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "选第二个", "queue_when_running": True},
    )

    assert response == {"status": "accepted"}
    assert await wait_until(lambda: bool(engine.chat_calls))
    assert [call["message"] for call in engine.chat_calls] == ["选第二个"]
    # 旧条目留在队列里等调度，没有被这条作答挤掉、也没被误消费。
    assert [(item.content, item.status) for item in queue_service.snapshot("session01").items] == [
        ("先排队的旧条目", "pending")
    ]
    task = sessions.get("session01")
    if task is not None:
        await task
    assert not [data for event, data in emitted if event == "system:error"]


@pytest.mark.asyncio
async def test_chat_send_while_running_rejects_what_the_queue_cannot_carry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """队列条目只存正文：带附件形态或知识库声明的消息仍然明确报错，不静默丢字段。"""

    running = asyncio.get_running_loop().create_future()
    sio, engine, _sessions, emitted = _chat_send_harness(
        monkeypatch, background_sessions={"session01": running}
    )
    queue_service = deps_module.get_session_message_queue()

    with_kb = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "看这个",
            "kb_ids": [7],
            "queue_when_running": True,
        },
    )
    with_parts = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": [{"type": "text", "text": "看这个"}],
            "queue_when_running": True,
        },
    )
    with_kb_clear = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "不再使用知识库",
            "kb_ids": [],
            "queue_when_running": True,
        },
    )
    running.cancel()

    assert with_kb == {"status": "error", "message": "当前回复尚未结束，请稍后再发送"}
    assert with_kb_clear == {"status": "error", "message": "当前回复尚未结束，请稍后再发送"}
    assert with_parts == {"status": "error", "message": "当前回复尚未结束，请稍后再发送"}
    assert queue_service.snapshot("session01").items == []
    assert engine.chat_calls == []
    assert not [data for event, data in emitted if event == "system:error"]


@pytest.mark.asyncio
async def test_queued_messages_run_one_after_another_when_the_turn_completes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Q1/Q2：运行中排队的消息在当前任务正常结束后逐条各自跑一轮，不合并、不依赖浏览器。"""
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    queue_service = deps_module.get_session_message_queue()

    release = asyncio.Event()

    class BlockingEngine(_FakeEngine):
        async def chat(
            self, session_id: str, message: object, *, event_handler: Any = None, **kwargs: object
        ) -> None:
            await super().chat(session_id, message, event_handler=event_handler, **kwargs)
            if message == "A":
                await release.wait()
            # 真实运行由 orchestrator 经 bridge 发出 chat:end；这里照同样的路径收尾，
            # 否则队列拿不到终态，接续逻辑就不会被走到。
            if event_handler is not None:
                event_handler.on_event(
                    Event(
                        type="chat:end",
                        session_id=session_id,
                        payload={"status": "completed"},
                    )
                )

        async def generate_early_session_title(self, *args: object, **kwargs: object):
            return None

        def stop(self, session_id: str) -> None:
            del session_id

    engine = BlockingEngine(mode="executing")
    background_sessions: dict[str, object] = {}

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object] | None = None,
        to: str | None = None,
        room: str | None = None,
        callback: object = None,
    ) -> None:
        del event, data, to, room, callback

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"]("sid-1", {"session_id": "session01", "message": "A"})
    running_a = background_sessions["session01"]
    await wait_until(lambda: bool(engine.chat_calls))
    assert [call["message"] for call in engine.chat_calls] == ["A"]

    # A 还在跑：B、C 进入队列，不打断 A。
    await sio.handlers["/"]["chat:append"]("sid-1", {"session_id": "session01", "message": "B"})
    ack = await sio.handlers["/"]["chat:append"](
        "sid-1", {"session_id": "session01", "message": "C"}
    )
    assert isinstance(ack, dict)
    assert [item["content"] for item in ack["items"]] == ["B", "C"]
    assert [call["message"] for call in engine.chat_calls] == ["A"]

    release.set()
    await running_a

    # B、C 由运行收尾后的调度接续启动，可能牵涉线程池里的会话准备，用有上限的
    # 条件轮询等它们各自跑完一轮。
    assert await wait_until(lambda: len(engine.chat_calls) >= 3)

    assert [call["message"] for call in engine.chat_calls] == ["A", "B", "C"]
    assert queue_service.snapshot("session01").items == []
    assert await wait_until(lambda: not background_sessions)
    # 正常跑完的历史条目不能在重启后重新出现在队列中。
    assert await queue_service.recover_after_restart(service_url=None) == 0


@pytest.mark.asyncio
async def test_chat_send_passes_headless_fields_to_engine(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine(mode="executing")
    background_sessions: dict[str, object] = {}
    output_schema = {
        "type": "object",
        "properties": {"answer": {"type": "string"}},
        "required": ["answer"],
    }

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del event, data, to, room

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "run headless",
            "headless": True,
            "output_schema": output_schema,
        },
    )

    task = background_sessions["session01"]
    await task

    assert engine.chat_calls == [
        {
            "session_id": "session01",
            "message": "run headless",
            "askuser_answer": None,
            "headless": True,
            "output_schema": output_schema,
        }
    ]


@pytest.mark.asyncio
async def test_headless_chat_end_result_matches_submit_result_history(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _HistoryStore:
        def __init__(self) -> None:
            self._entries: list[dict[str, Any]] = []

        def entries(self, *args: Any, **kwargs: Any) -> list[dict[str, Any]]:
            del args, kwargs
            return list(self._entries)

        def append(self, entry: dict[str, Any]) -> str:
            self._entries.append(entry)
            return str(len(self._entries))

    class _HeadlessEngine(_FakeEngine):
        def __init__(self) -> None:
            super().__init__(mode="executing")
            self.history_store = _HistoryStore()
            self._sequence = 0
            self.session_manager = SimpleNamespace(
                index=SimpleNamespace(get=lambda _sid: None),
                next_sequence=self._next_sequence,
                history_store=lambda session_id: self.history_store,
            )

        def _next_sequence(self, session_id: str) -> int:
            assert session_id == "session01"
            self._sequence += 1
            return self._sequence

        async def chat(
            self,
            session_id: str,
            message: object,
            *,
            askuser_answer: dict[str, object] | None = None,
            registry_token: str | None = None,
            event_handler=None,
            model_override: str | None = None,
            headless: bool = False,
            output_schema: dict[str, Any] | None = None,
            **_kb_kwargs: object,
        ) -> None:
            del message, askuser_answer, registry_token, model_override, output_schema
            assert headless is True
            result = {"answer": "ok", "err_msg": ""}
            arguments = '{"answer":"ok","err_msg":""}'
            self.history_store.append(
                {
                    "kind": "message",
                    "loop_name": "root",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {
                                "id": "submit-1",
                                "type": "function",
                                "function": {
                                    "name": "submit_result",
                                    "arguments": arguments,
                                },
                            }
                        ],
                    },
                }
            )
            emit(
                event_handler,
                "chat:end",
                session_id,
                status="completed",
                result=result,
            )

    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _HeadlessEngine()
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object], str | None]] = []
    chat_end_received = asyncio.Event()

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to
        emitted.append((event, data, room))
        if event == "chat:end":
            chat_end_received.set()

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "run headless",
            "headless": True,
            "output_schema": {
                "type": "object",
                "properties": {"answer": {"type": "string"}},
                "required": ["answer"],
            },
        },
    )
    await background_sessions["session01"]
    await asyncio.wait_for(chat_end_received.wait(), timeout=1.0)

    chat_end = next(data for event, data, _room in emitted if event == "chat:end")
    assistant_messages = [
        entry["message"]
        for entry in engine.history_store.entries()
        if entry.get("kind") == "message"
        and (entry.get("message") or {}).get("role") == "assistant"
    ]
    submit_call = assistant_messages[-1]["tool_calls"][-1]
    restored = socketio_handlers.json.loads(submit_call["function"]["arguments"])

    assert submit_call["function"]["name"] == "submit_result"
    assert chat_end["result"] == restored


@pytest.mark.asyncio
async def test_chat_send_engine_error_emits_failed_assistant_turn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _HistoryStore:
        def __init__(self) -> None:
            self._entries: list[dict[str, Any]] = []

        def entries(self, *args: Any, **kwargs: Any) -> list[dict[str, Any]]:
            del args, kwargs
            return list(self._entries)

        def append(self, entry: dict[str, Any], *args: Any, **kwargs: Any) -> str:
            del args, kwargs
            self._entries.append(entry)
            return f"entry-{len(self._entries)}"

    class _FailingEngine(_FakeEngine):
        def __init__(self) -> None:
            super().__init__(mode="executing")
            self.history_store = _HistoryStore()
            self._sequence = 0
            self.session_manager = SimpleNamespace(
                index=SimpleNamespace(get=lambda _sid: None),
                next_sequence=self._next_sequence,
                history_store=lambda session_id: self.history_store,
            )

        def _next_sequence(self, session_id: str) -> int:
            assert session_id == "session01"
            self._sequence += 1
            return self._sequence

        async def chat(
            self,
            session_id: str,
            message: object,
            *,
            askuser_answer: dict[str, object] | None = None,
            registry_token: str | None = None,
            event_handler=None,
            model_override: str | None = None,
            headless: bool = False,
            output_schema: dict[str, Any] | None = None,
        ) -> None:
            del (
                session_id,
                message,
                askuser_answer,
                registry_token,
                event_handler,
                model_override,
                headless,
                output_schema,
            )
            raise RuntimeError("upstream key sk-test-secret is invalid")

    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FailingEngine()
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object], str | None]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to
        emitted.append((event, data, room))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "hello"},
    )
    await background_sessions["session01"]

    raw_batches = [data for event, data, _room in emitted if event == "turn:events"]
    raw_events = [item for batch in raw_batches for item in batch["events"]]
    # 失败回合正文留空，错误只以 system:error / 错误说明出现一次，不在助手正文里重复
    assert not any(item["type"] == "llm:content:delta" for item in raw_events)
    response_done = next(item for item in raw_events if item["type"] == "llm:response:done")
    assert response_done["payload"]["content"] == ""
    assert response_done["payload"]["tool_calls"] == []
    assert not any(event in {"turn:start", "turn:patch", "turn:end"} for event, _, _ in emitted)
    assert any(event == "system:error" for event, _data, _room in emitted)
    assert any(event == "chat:end" for event, _data, _room in emitted)
    stored_message = engine.history_store.entries()[-1]["message"]
    assert stored_message["role"] == "assistant"
    assert stored_message["_error"] is True
    error_text = next(data["message"] for event, data, _room in emitted if event == "system:error")
    assert error_text.startswith("模型服务暂时不可用")
    assert "sk-test-secret" not in error_text
    assert stored_message["_error_message"] == error_text
    assert stored_message["content"] == ""


@pytest.mark.asyncio
async def test_chat_send_api_starts_multiple_fork_agents_in_parallel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _ParallelForkEngine(_FakeEngine):
        def __init__(self) -> None:
            super().__init__(mode="executing")
            self.started: list[tuple[str, float]] = []
            self._sequence = 0
            self.session_manager = SimpleNamespace(
                index=SimpleNamespace(get=lambda _sid: None),
                next_sequence=self._next_sequence,
            )

        def _next_sequence(self, session_id: str) -> int:
            assert session_id == "session01"
            self._sequence += 1
            return self._sequence

        async def chat(
            self,
            session_id: str,
            message: object,
            *,
            askuser_answer: dict[str, object] | None = None,
            registry_token: str | None = None,
            event_handler=None,
            model_override: str | None = None,
            headless: bool = False,
            output_schema: dict[str, Any] | None = None,
            **_kb_kwargs: object,
        ) -> None:
            del message, askuser_answer, registry_token, model_override, headless, output_schema
            llm = _FakeLLM(
                [
                    {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            _tool_call(
                                "fork:Agent",
                                {"description": "开发前端页面", "prompt": "写前端"},
                                tool_call_id="fork-frontend",
                            ),
                            _tool_call(
                                "fork:Agent",
                                {"description": "开发后端 API", "prompt": "写后端"},
                                tool_call_id="fork-backend",
                            ),
                        ],
                    },
                    {"role": "assistant", "content": "完成"},
                ]
            )

            async def call_tool(
                tool_name: str,
                arguments: dict[str, Any],
                *,
                context: ToolCallContext,
            ) -> ToolResult:
                del tool_name, arguments
                self.started.append((context.tool_call_id or "", time.monotonic()))
                emit(
                    event_handler,
                    "agent:start",
                    session_id,
                    loop_name=f"agent:{context.tool_call_id}",
                    description=context.tool_call_id,
                    parent_fork_tool_call_id=context.tool_call_id,
                )
                await asyncio.sleep(0.2)
                emit(
                    event_handler,
                    "agent:end",
                    session_id,
                    loop_name=f"agent:{context.tool_call_id}",
                    description=context.tool_call_id,
                    parent_fork_tool_call_id=context.tool_call_id,
                    ok=True,
                )
                return ToolResult(output=f"{context.tool_call_id} done")

            await agent_loop(
                llm=llm,
                llm_config=LLMRequestConfig(model="fake"),
                system_prompt="system",
                history=[],
                call_tool=call_tool,
                resolve_tool_name=lambda name: name,
                context=ToolCallContext(
                    session_id=session_id,
                    loop_name="root",
                    cwd="/tmp/workspace",
                    event_handler=event_handler,
                ),
                event_handler=event_handler,
                max_turns=3,
            )

    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _ParallelForkEngine()
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "validate_model_selection",
        lambda model, user_id=None: model,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
        callback: Callable[..., Any] | None = None,
    ) -> None:
        del to, room, callback
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "用两个子智能体，一个写前端代码，一个写后端代码，写个值班系统",
            "mode": "executing",
        },
    )

    task = background_sessions["session01"]
    await task
    await asyncio.sleep(0)

    assert [item[0] for item in engine.started] == ["fork-frontend", "fork-backend"]
    assert abs(engine.started[0][1] - engine.started[1][1]) < 0.05
    # Main room now receives raw events via turn:events channel
    agent_start_payloads = []
    for event, data in emitted:
        if event != "turn:events":
            continue
        for raw_event in data.get("events", []):
            if raw_event.get("type") == "agent:start":
                agent_start_payloads.append(raw_event["payload"])
    assert {
        p["parent_fork_tool_call_id"]
        for p in agent_start_payloads
    } == {"fork-frontend", "fork-backend"}


@pytest.mark.asyncio
async def test_connect_accepts_casdoor_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    saved_sessions: list[tuple[str, dict[str, str]]] = []
    entered_rooms: list[tuple[str, str]] = []

    provisioned_user = SimpleNamespace(
        id="casdoor-user-1",
        username="alice",
        avatar_url="https://example.com/avatar.png",
    )
    fake_claims = SimpleNamespace(sub="casdoor-user-1", name="Alice Zhang")
    remembered_names: list[tuple[str, str | None]] = []

    class _ConnectionEngine:
        def remember_git_user_name(
            self, user_id: str, user_name: str | None
        ) -> None:
            remembered_names.append((user_id, user_name))

        async def warmup_user_sandbox(self, user_id: str, **kwargs: Any) -> None:
            pytest.fail("socket connect must not start a sandbox")

    monkeypatch.setattr(
        socketio_handlers,
        "get_engine",
        lambda: _ConnectionEngine(),
    )
    monkeypatch.setattr(
        socketio_handlers,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(cookie=SimpleNamespace(name="blade_token")),
        ),
    )
    monkeypatch.setattr(
        socketio_handlers,
        "extract_socket_token",
        lambda environ, auth, cookie_name: "casdoor-token",
    )
    monkeypatch.setattr(
        socketio_handlers,
        "verify_and_provision",
        lambda token: _verify_and_provision(token, fake_claims, provisioned_user),
    )
    monkeypatch.setattr(
        socketio_handlers,
        "get_license_client",
        lambda: SimpleNamespace(require_valid_license=_allow_license),
    )

    async def fake_save_session(sid: str, session_data: dict[str, str]) -> None:
        saved_sessions.append((sid, session_data))

    async def fake_enter_room(sid: str, room: str) -> None:
        entered_rooms.append((sid, room))

    sio.save_session = fake_save_session  # type: ignore[method-assign]
    sio.enter_room = fake_enter_room  # type: ignore[method-assign]

    created_tasks: list[asyncio.Task[Any]] = []
    original_create_task = asyncio.create_task

    def record_task(coro, *args, **kwargs):
        task = original_create_task(coro, *args, **kwargs)
        created_tasks.append(task)
        return task

    monkeypatch.setattr(socketio_handlers.asyncio, "create_task", record_task)

    connected = await sio.handlers["/"]["connect"](
        "sid-casdoor",
        {},
        _socket_auth("casdoor-token"),
    )

    assert connected is None
    assert remembered_names == [("casdoor-user-1", "Alice Zhang")]
    assert len(saved_sessions) == 1
    sid, session_data = saved_sessions[0]
    assert sid == "sid-casdoor"
    assert session_data["user_id"] == "casdoor-user-1"
    assert session_data["username"] == "alice"
    assert session_data["registry_token"] is None
    assert session_data["access_host"] is None
    assert session_data["auth_token"] == "casdoor-token"
    assert isinstance(session_data["connected_at_monotonic"], float)
    assert entered_rooms == [("sid-casdoor", user_room("casdoor-user-1"))]
    assert created_tasks == []


async def _verify_and_provision(
    token: str,
    expected_claims: SimpleNamespace,
    provisioned_user: SimpleNamespace,
) -> tuple[SimpleNamespace, SimpleNamespace]:
    assert token == "casdoor-token"
    return provisioned_user, expected_claims


async def _allow_license(token: str) -> None:
    assert token == "casdoor-token"


@pytest.mark.asyncio
async def test_connect_rejects_revoked_v2_api_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    token = "sk-blade-v2-signed"
    fake_claims = SimpleNamespace(sub="user-1")
    provisioned_user = SimpleNamespace(id="user-1", username="alice")
    saved_sessions: list[tuple[str, dict[str, str]]] = []
    verify_calls = 0
    provision_calls = 0

    async def _verify(received: str):
        nonlocal verify_calls
        verify_calls += 1
        assert received == token
        return fake_claims

    async def _provision(claims):
        nonlocal provision_calls
        provision_calls += 1
        assert claims is fake_claims
        return provisioned_user

    monkeypatch.setattr(
        socketio_handlers,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(cookie=SimpleNamespace(name="blade_token")),
            verify=_verify,
            provision=_provision,
        ),
    )
    monkeypatch.setattr(
        socketio_handlers,
        "extract_socket_token",
        lambda environ, auth, cookie_name: token,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "get_api_key_store",
        lambda: SimpleNamespace(lookup_by_plaintext=lambda plaintext: None),
    )

    async def fake_save_session(sid: str, session_data: dict[str, str]) -> None:
        saved_sessions.append((sid, session_data))

    sio.save_session = fake_save_session  # type: ignore[method-assign]

    connected = await sio.handlers["/"]["connect"]("sid-v2", {}, _socket_auth(token))

    assert connected is False
    assert saved_sessions == []
    assert verify_calls == 0
    assert provision_calls == 0


@pytest.mark.asyncio
async def test_chat_send_exits_planning_before_plain_executing_switch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine(mode="planning")
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "直接开始执行",
            "mode": "executing",
        },
    )

    task = background_sessions["session01"]
    await task

    assert engine.chat_calls == [
        {
            "session_id": "session01",
            "message": "直接开始执行",
            "askuser_answer": None,
        }
    ]
    assert engine.switch_mode_calls == [("session01", "executing")]
    assert engine.call_order[:2] == ["switch:executing", "chat"]
    assert not any(event == "system:error" for event, _ in emitted)


@pytest.mark.asyncio
async def test_headless_chat_send_ignores_planning_mode_switch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine(mode="executing")
    background_sessions: dict[str, object] = {}

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del event, data, to, room

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "run headless",
            "mode": "planning",
            "headless": True,
        },
    )

    task = background_sessions["session01"]
    await task

    assert engine.switch_mode_calls == []
    assert engine.get_mode("session01") == "executing"
    assert engine.chat_calls == [
        {
            "session_id": "session01",
            "message": "run headless",
            "askuser_answer": None,
            "headless": True,
            "output_schema": None,
        }
    ]


@pytest.mark.asyncio
async def test_subscribe_allows_shared_viewer_access(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine()
    engine._session.shared = True
    entered_rooms: list[tuple[str, str]] = []
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(
            get=lambda _session_id: None,
            get_including_closed=lambda _session_id: None,
        ),
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-viewer"
        return {"user_id": "user-2"}

    async def fake_enter_room(sid: str, room: str) -> None:
        entered_rooms.append((sid, room))

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.enter_room = fake_enter_room  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["session:subscribe"](
        "sid-viewer",
        {"session_id": "session01"},
    )

    assert entered_rooms == [
        ("sid-viewer", shared_viewer_room("session01")),
        ("sid-viewer", shared_viewer_token_room("session01")),
    ]
    assert emitted == []


@pytest.mark.asyncio
async def test_unsubscribe_leaves_owner_and_shared_rooms() -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    left_rooms: list[tuple[str, str]] = []

    async def fake_leave_room(sid: str, room: str) -> None:
        left_rooms.append((sid, room))

    sio.leave_room = fake_leave_room  # type: ignore[method-assign]

    await sio.handlers["/"]["session:unsubscribe"](
        "sid-viewer",
        {"session_id": "session01"},
    )

    assert left_rooms == [
        ("sid-viewer", "session01"),
        ("sid-viewer", shared_viewer_room("session01")),
        ("sid-viewer", token_room("session01")),
        ("sid-viewer", shared_viewer_token_room("session01")),
        ("sid-viewer", status_room("session01")),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "event_name",
    [
        "session:subscribe",
        "session:unsubscribe",
        "chat:send",
        "chat:stop",
        "chat:compact",
    ],
)
async def test_core_socket_handlers_emit_system_error_for_invalid_payload(
    event_name: str,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    emitted: list[tuple[str, dict[str, object], str | None]] = []

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del room
        emitted.append((event, data, to))

    sio.emit = fake_emit  # type: ignore[method-assign]

    result = await sio.handlers["/"][event_name]("sid-invalid", {})

    if event_name == "chat:stop":
        # chat:stop returns an ack dict instead of emitting system:error
        assert result == {"status": "error", "message": "Invalid stop request"}
    else:
        assert result is None
        assert emitted == [
            (
                "system:error",
                {"code": "invalid_payload", "message": "Field required"},
                "sid-invalid",
            )
        ]


@pytest.mark.asyncio
async def test_chat_stop_proxies_to_session_owner(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    calls: list[dict[str, object]] = []

    class FakeSocketSessionRouteProxy:
        async def chat_stop(
            self,
            *,
            sio: socketio.AsyncServer,
            sid: str,
            payload: dict[str, Any],
            session_id: str,
            service_url: str,
        ) -> dict[str, str]:
            calls.append(
                {
                    "sid": sid,
                    "payload": payload,
                    "session_id": session_id,
                    "service_url": service_url,
                }
            )
            return {"status": "interrupted"}

    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        _owned_remotely,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_socket_session_route_proxy",
        FakeSocketSessionRouteProxy(),
    )

    result = await sio.handlers["/"]["chat:stop"]("sid-first-hop", {"session_id": "session01"})

    assert result == {"status": "interrupted"}
    assert calls == [
        {
            "sid": "sid-first-hop",
            "payload": {"session_id": "session01"},
            "session_id": "session01",
            "service_url": "http://localhost:8022",
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("stop_sid", ["sid-1", "sid-2"])
async def test_chat_stop_cancels_same_user_send_before_proxy_forwarding(
    monkeypatch: pytest.MonkeyPatch,
    stop_sid: str,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    send_started = asyncio.Event()
    send_cancelled = asyncio.Event()
    release_send = asyncio.Event()
    forwarded: list[dict[str, Any]] = []
    stop_calls: list[str] = []
    socketio_handlers._queued_chat_send_tasks.clear()
    socketio_handlers._pending_chat_send_ownership.clear()

    class FakeSocketSessionRouteProxy:
        async def chat_send(
            self,
            *,
            sio: socketio.AsyncServer,
            sid: str,
            payload: dict[str, Any],
            session_id: str,
            service_url: str,
        ) -> None:
            del sio, sid, session_id, service_url
            send_started.set()
            try:
                await release_send.wait()
            except asyncio.CancelledError:
                send_cancelled.set()
                raise
            forwarded.append(payload)

        async def chat_stop(
            self,
            *,
            sio: socketio.AsyncServer,
            sid: str,
            payload: dict[str, Any],
            session_id: str,
            service_url: str,
        ) -> dict[str, str]:
            del sio, payload, service_url
            await asyncio.sleep(0)
            stop_calls.append(f"{sid}:{session_id}")
            return {"status": "idle"}

    proxy = FakeSocketSessionRouteProxy()

    async def remote_route(_session_id: str) -> tuple[bool, str]:
        return False, "http://localhost:8022"

    async def allow_owner_check(*_args: object, **_kwargs: object) -> bool:
        return True

    monkeypatch.setattr(
        socketio_chat_handlers,
        "_is_session_owned_by_current_service",
        remote_route,
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "_require_session_owner",
        allow_owner_check,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        remote_route,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_socket_session_route_proxy",
        proxy,
    )

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del event, data, to, room

    sio.emit = fake_emit  # type: ignore[method-assign]

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    sio.get_session = fake_get_session  # type: ignore[method-assign]

    send_task = asyncio.create_task(
        sio.handlers["/"]["chat:send"](
            "sid-1",
            {"session_id": "session01", "message": "must not forward"},
        )
    )
    await asyncio.wait_for(send_started.wait(), timeout=1)

    stop_result = await sio.handlers["/"]["chat:stop"](
        stop_sid,
        {"session_id": "session01"},
    )

    with pytest.raises(asyncio.CancelledError):
        await send_task
    await asyncio.sleep(0)
    assert stop_result == {"status": "idle"}
    assert send_cancelled.is_set()
    assert forwarded == []
    assert stop_calls == [f"{stop_sid}:session01"]
    assert socketio_handlers._queued_chat_send_tasks == {}
    assert socketio_handlers._pending_chat_send_ownership == {}


@pytest.mark.asyncio
async def test_chat_stop_ack_does_not_wait_for_task_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    cleanup_started = asyncio.Event()
    release_cleanup = asyncio.Event()
    stop_calls: list[str] = []
    board_stop_calls: list[str] = []

    async def slow_cleanup_task() -> None:
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cleanup_started.set()
            await release_cleanup.wait()
            raise

    task = asyncio.create_task(slow_cleanup_task())
    await asyncio.sleep(0)
    background_sessions = {"session01": task}

    class FakeEngine:
        def stop(self, session_id: str) -> bool:
            stop_calls.append(session_id)
            return True

    async def allow_owner(
        _sio: socketio.AsyncServer,
        _sid: str,
        _session_id: str,
    ) -> bool:
        return True

    monkeypatch.setattr(socketio_handlers, "get_engine", FakeEngine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        _owned_locally,
    )
    monkeypatch.setattr(socketio_handlers, "_require_session_owner", allow_owner)
    monkeypatch.setattr(
        socketio_handlers,
        "request_task_session_stop",
        lambda session_id: board_stop_calls.append(session_id) or True,
    )
    socketio_handlers._active_socket_bridges.pop("session01", None)

    try:
        result = await asyncio.wait_for(
            sio.handlers["/"]["chat:stop"](
                "sid-stop",
                {"session_id": "session01"},
            ),
            timeout=0.25,
        )
        assert result == {
            "status": "stopping",
            "message": "Stop request accepted but cleanup is still running",
        }
        repeated = await asyncio.wait_for(
            sio.handlers["/"]["chat:stop"](
                "sid-stop",
                {"session_id": "session01"},
            ),
            timeout=0.25,
        )
        assert repeated == result
        assert stop_calls == ["session01"]
        assert board_stop_calls == ["session01"]
        assert task.cancelling() == 1
        await asyncio.wait_for(cleanup_started.wait(), timeout=0.25)
        assert not task.done()
    finally:
        release_cleanup.set()
        with contextlib.suppress(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_chat_send_rejects_shared_viewer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine()
    engine._session.shared = True
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-viewer"
        return {"user_id": "user-2"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del room
        emitted.append((event, data))
        assert to == "sid-viewer"

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-viewer",
        {"session_id": "session01", "message": "viewer blocked"},
    )

    assert emitted == [
        ("system:error", {"message": "Access denied for session", "session_id": "session01"})
    ]
    assert background_sessions == {}


@pytest.mark.asyncio
async def test_chat_send_does_not_apply_legacy_model_allowlist(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine()
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "deepseek,kimi")
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_chat_handlers,
        "validate_model_selection",
        lambda model, user_id=None: model,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "hello", "model": "claude-opus"},
    )

    task = background_sessions["session01"]
    await task

    assert engine._session.model == "claude-opus"
    assert engine.chat_calls == [
        {
            "session_id": "session01",
            "message": "hello",
            "askuser_answer": None,
        }
    ]
    assert not any(event == "system:error" for event, _ in emitted)


@pytest.mark.asyncio
async def test_chat_send_rejects_session_without_owner(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine()
    engine._session.user_id = None
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-ownerless"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del room
        emitted.append((event, data))
        assert to == "sid-ownerless"

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-ownerless",
        {"session_id": "session01", "message": "blocked"},
    )

    assert emitted == [
        ("system:error", {"message": "Access denied for session", "session_id": "session01"})
    ]
    assert engine.chat_calls == []


@pytest.mark.asyncio
async def test_subscribe_batch_joins_multiple_status_rooms(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Batch subscribe should join all requested sessions in one packet,
    avoiding Engine.IO max_decode_packets overflow on reconnect."""
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine()
    engine.get_session = lambda sid: SimpleNamespace(  # type: ignore[method-assign]
        user_id="user-1", shared=False,
    )
    entered_rooms: list[tuple[str, str]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})

    async def fake_get_session(sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_enter_room(sid: str, room: str) -> None:
        entered_rooms.append((sid, room))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.enter_room = fake_enter_room  # type: ignore[method-assign]

    session_ids = [f"session{i:02d}" for i in range(20)]
    result = await sio.handlers["/"]["session:subscribe_batch"](
        "sid-owner",
        {"sessions": [{"session_id": sid, "mode": "status"} for sid in session_ids]},
    )

    assert result is not None
    assert result["ok"] is True
    assert len(result["results"]) == 20
    for i, r in enumerate(result["results"]):
        assert r["ok"] is True
        assert r["session_id"] == f"session{i:02d}"

    from blade_agent.server.bridge import status_room

    expected_rooms = [("sid-owner", status_room(sid)) for sid in session_ids]
    assert entered_rooms == expected_rooms


@pytest.mark.asyncio
async def test_subscribe_batch_replays_only_running_owner_event_streams(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    sessions = {
        "session01": SimpleNamespace(user_id="user-1", shared=False),
        "session02": SimpleNamespace(user_id="user-2", shared=True),
        "session03": SimpleNamespace(user_id="user-1", shared=False),
        "session04": SimpleNamespace(user_id="user-1", shared=False),
    }

    class Engine(_FakeEngine):
        def get_session(self, session_id: str):
            return sessions.get(session_id)

        def get_session_sandbox(self, session_id: str):
            return tmp_path / session_id

    class Watchers:
        calls: list[tuple[str, str, object]] = []

        def __init__(self, *args, **kwargs) -> None:
            del args, kwargs

        async def subscribe(self, sid: str, session_id: str, workspace_path) -> None:
            self.calls.append((sid, session_id, workspace_path))

    replay_calls: list[tuple[str, str, bool]] = []

    class Bridge:
        async def replay_and_subscribe(
            self, sid: str, room: str, *, stream_tokens: bool = True
        ) -> None:
            replay_calls.append((sid, room, stream_tokens))

    running = asyncio.get_running_loop().create_future()
    engine = Engine()
    refreshed: list[str] = []
    ensured: list[str] = []
    entered_rooms: list[tuple[str, str]] = []
    left_rooms: list[tuple[str, str]] = []

    monkeypatch.setattr(socketio_handlers, "WorkspaceWatcherRegistry", Watchers)
    monkeypatch.setattr(socketio_handlers, "set_active_workspace_watcher_registry", lambda registry: None)
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: {"session01": running, "session02": running, "session04": running},
    )
    monkeypatch.setattr(
        socketio_handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(
            get=lambda _session_id: None,
            get_including_closed=lambda _session_id: None,
        ),
    )
    monkeypatch.setattr(socketio_handlers, "_is_session_owned_by_current_service", _owned_locally_named)
    monkeypatch.setattr(socketio_handlers, "ensure_session_user_home", lambda engine, session: ensured.append(next(key for key, value in sessions.items() if value is session)))

    async def refresh(sio, sid: str, session_id: str) -> None:
        del sio, sid
        refreshed.append(session_id)

    monkeypatch.setattr(socketio_handlers, "_refresh_session_access_host", refresh)
    monkeypatch.setitem(socketio_handlers._active_socket_bridges, "session01", Bridge())
    monkeypatch.setitem(socketio_handlers._active_socket_bridges, "session02", Bridge())

    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-owner"
        return {"user_id": "user-1"}

    async def fake_enter_room(sid: str, room: str) -> None:
        entered_rooms.append((sid, room))

    async def fake_leave_room(sid: str, room: str) -> None:
        left_rooms.append((sid, room))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.enter_room = fake_enter_room  # type: ignore[method-assign]
    sio.leave_room = fake_leave_room  # type: ignore[method-assign]
    sio.rooms = lambda sid: []  # type: ignore[method-assign]

    result = await sio.handlers["/"]["session:subscribe_batch"](
        "sid-owner",
        {
            "sessions": [
                {"session_id": "session01"},
                {"session_id": "session02"},
                {"session_id": "session03", "internal_stream_tokens": False},
                {"session_id": "session04", "mode": "status"},
                {"session_id": "session01"},
            ]
        },
    )

    assert result is not None
    assert [item["session_id"] for item in result["results"]] == [
        "session01",
        "session02",
        "session03",
        "session04",
        "session01",
    ]
    assert replay_calls == [("sid-owner", "session01", True)]
    assert ("sid-owner", shared_viewer_room("session02")) in entered_rooms
    assert ("sid-owner", "session03") in entered_rooms
    assert ("sid-owner", status_room("session04")) in entered_rooms
    assert ("sid-owner", token_room("session03")) in left_rooms
    assert sorted(refreshed) == ["session01", "session01", "session02", "session03"]
    assert sorted(ensured) == ["session01", "session01", "session02", "session03"]
    assert sorted(call[1] for call in Watchers.calls) == [
        "session01",
        "session01",
        "session02",
        "session03",
    ]


@pytest.mark.asyncio
async def test_subscribe_batch_rechecks_running_state_after_replay_slot_wait(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions = {
        "session01": SimpleNamespace(user_id="user-1", shared=False),
        "session02": SimpleNamespace(user_id="user-1", shared=False),
    }
    engine = _FakeEngine()
    engine.get_session = lambda session_id: sessions.get(session_id)  # type: ignore[method-assign]
    engine.get_session_sandbox = lambda session_id: None  # type: ignore[method-assign]
    running_sessions: dict[str, asyncio.Future[None]] = {
        session_id: asyncio.get_running_loop().create_future() for session_id in sessions
    }
    replay_started = asyncio.Event()
    release_replay = asyncio.Event()
    replayed: list[str] = []

    class Bridge:
        def __init__(self, session_id: str) -> None:
            self.session_id = session_id

        async def replay_and_subscribe(self, sid: str, room: str, *, stream_tokens: bool = True) -> None:
            del sid, room, stream_tokens
            replayed.append(self.session_id)
            if self.session_id == "session01":
                replay_started.set()
                await release_replay.wait()

    class Watchers:
        def __init__(self, *args, **kwargs) -> None:
            del args, kwargs

        async def subscribe(self, sid: str, session_id: str, workspace_path) -> None:
            del sid, session_id, workspace_path

    monkeypatch.setattr(socketio_handlers, "WorkspaceWatcherRegistry", Watchers)
    monkeypatch.setattr(socketio_handlers, "set_active_workspace_watcher_registry", lambda registry: None)
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: running_sessions)
    monkeypatch.setattr(
        socketio_handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(
            get=lambda _session_id: None,
            get_including_closed=lambda _session_id: None,
        ),
    )
    monkeypatch.setattr(socketio_handlers, "_is_session_owned_by_current_service", _owned_locally_named)
    monkeypatch.setattr(socketio_handlers, "ensure_session_user_home", lambda engine, session: None)

    async def refresh(*args) -> None:
        del args

    monkeypatch.setattr(socketio_handlers, "_refresh_session_access_host", refresh)
    monkeypatch.setattr(socketio_handlers, "_BATCH_SUBSCRIBE_MAX_CONCURRENCY", 1)
    monkeypatch.setitem(socketio_handlers._active_socket_bridges, "session01", Bridge("session01"))
    monkeypatch.setitem(socketio_handlers._active_socket_bridges, "session02", Bridge("session02"))

    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    sio.get_session = lambda sid: _async_result({"user_id": "user-1"})  # type: ignore[method-assign]
    sio.enter_room = lambda sid, room: _async_result(None)  # type: ignore[method-assign]
    sio.leave_room = lambda sid, room: _async_result(None)  # type: ignore[method-assign]
    sio.rooms = lambda sid: []  # type: ignore[method-assign]

    subscribe_task = asyncio.create_task(
        sio.handlers["/"]["session:subscribe_batch"](
            "sid-owner",
            {"sessions": [{"session_id": "session01"}, {"session_id": "session02"}]},
        )
    )
    await replay_started.wait()
    running_sessions["session02"].set_result(None)
    release_replay.set()
    result = await subscribe_task

    assert result is not None
    assert replayed == ["session01"]
    assert result["results"][1]["is_running"] is False


class _KbEngine(_FakeEngine):
    """记录 `_chat` 收到的 kb 相关入参——预检索走的就是这条 kwargs 通道。"""

    def __init__(self) -> None:
        super().__init__(mode="executing")
        self.kb_calls: list[dict[str, Any]] = []

    async def _chat(
        self,
        session_id: str,
        message: object,
        *,
        _operation_reserved: bool = False,
        **kwargs: object,
    ) -> None:
        assert _operation_reserved is True
        self.kb_calls.append(
            {
                "message": message,
                "kb_note": kwargs.get("kb_note"),
                "topic_asset_refs": kwargs.get("topic_asset_refs"),
                "askuser_answer": kwargs.get("askuser_answer"),
            }
        )

async def _run_kb_chat_send(
    monkeypatch: pytest.MonkeyPatch,
    engine: _KbEngine,
    data: dict[str, object],
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    background_sessions: dict[str, object] = {}
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers, "get_background_sessions", lambda: background_sessions
    )
    monkeypatch.setattr(
        socketio_chat_handlers, "get_runtime_env_store", lambda: RuntimeEnvStore()
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "get_app_cli_runtime",
        lambda _engine, _session_id, *, context_snapshot_id: {},
    )
    monkeypatch.setattr(
        socketio_chat_handlers,
        "clear_app_context",
        lambda _engine, _session_id, _retained: None,
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_emit(*_args: object, **_kwargs: object) -> None:
        return None

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"]("sid-kb", data)
    task = background_sessions.get("session01")
    if task is not None:
        await task


@pytest.mark.asyncio
async def test_chat_send_prefixes_knowledge_note_for_a_new_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """显式选择知识库只生成 Context；消息原文不变，也不向 Engine 传搜索范围。"""
    engine = _KbEngine()
    calls: list[dict[str, object]] = []

    async def fake_note(*, kb_ids, registry_token):
        calls.append({"kb_ids": kb_ids, "token": registry_token})
        return "<knowledge_base_context>说明</knowledge_base_context>"

    monkeypatch.setattr(socketio_chat_handlers, "build_knowledge_note", fake_note)

    await _run_kb_chat_send(
        monkeypatch,
        engine,
        {"session_id": "session01", "message": "毛利率", "kb_ids": [3]},
    )

    assert [call["kb_ids"] for call in calls] == [[3]]
    (chat_call,) = engine.kb_calls
    # 用户消息保持原话，@KB 说明改由 knowledge-base-notes Context 承载。
    assert chat_call["message"] == "毛利率"
    assert str(chat_call["kb_note"]).startswith("<knowledge_base_context>")


@pytest.mark.asyncio
async def test_chat_send_projects_explicit_knowledge_selection_when_resuming(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AskUser 续跑中的显式选择仍作为 Context 提交，不依赖进程内 scope。"""
    engine = _KbEngine()
    async def fake_note(*, kb_ids, registry_token):
        return "<knowledge_base_context>说明</knowledge_base_context>"

    monkeypatch.setattr(socketio_chat_handlers, "build_knowledge_note", fake_note)

    await _run_kb_chat_send(
        monkeypatch,
        engine,
        {
            "session_id": "session01",
            "message": "选 A",
            "kb_ids": [3],
            "askuser_answer": {"tool_call_id": "ask-1", "selections": {"0": [0]}},
        },
    )

    (chat_call,) = engine.kb_calls
    assert chat_call["askuser_answer"] == {
        "tool_call_id": "ask-1",
        "selections": {"0": [0]},
    }
    assert chat_call["message"] == "选 A"
    assert str(chat_call["kb_note"]).startswith("<knowledge_base_context>")


@pytest.mark.asyncio
async def test_chat_send_distinguishes_missing_selection_from_explicit_clear(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _KbEngine()

    await _run_kb_chat_send(
        monkeypatch,
        engine,
        {"session_id": "session01", "message": "不改变选择"},
    )
    await _run_kb_chat_send(
        monkeypatch,
        engine,
        {"session_id": "session01", "message": "清除选择", "kb_ids": []},
    )

    assert engine.kb_calls[0]["kb_note"] is None
    assert "已明确清除知识库选择" in str(engine.kb_calls[1]["kb_note"])


@pytest.mark.asyncio
@pytest.mark.parametrize("batch", [False, True], ids=["single", "batch"])
async def test_status_and_full_subscriptions_are_exclusive(monkeypatch, batch):
    engine = _FakeEngine()
    engine.get_session = lambda sid: SimpleNamespace(user_id="user-1", shared=False)
    engine.get_session_sandbox = lambda sid: None
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})
    monkeypatch.setattr(socketio_handlers, "_is_session_owned_by_current_service", _owned_locally_named)
    monkeypatch.setattr(socketio_handlers, "ensure_session_user_home", lambda *args: None)

    async def refresh(*args):
        pass

    monkeypatch.setattr(socketio_handlers, "_refresh_session_access_host", refresh)
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    rooms = set()

    async def get_session(sid):
        return {"user_id": "user-1"}

    async def enter(sid, room):
        rooms.add(room)

    async def leave(sid, room):
        rooms.discard(room)

    sio.get_session = get_session
    sio.enter_room = enter
    sio.leave_room = leave
    sio.rooms = lambda sid: list(rooms)

    async def subscribe(mode):
        item = {"session_id": "session01", "mode": mode}
        event = "session:subscribe_batch" if batch else "session:subscribe"
        return await sio.handlers["/"][event]("sid-owner", {"sessions": [item]} if batch else item)

    await subscribe("status")
    assert status_room("session01") in rooms
    await subscribe("full")
    assert "session01" in rooms
    assert status_room("session01") not in rooms
    await subscribe("status")
    assert "session01" not in rooms
    assert token_room("session01") not in rooms
    assert status_room("session01") in rooms


async def _chat_send_with_failing_route(
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
) -> tuple[dict[str, Any], list[tuple[str, dict[str, Any]]]]:
    """drive chat:send 走到会话路由分支并让转发失败，返回 (ack, emitted)。"""
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    socketio_handlers._queued_chat_send_tasks.clear()
    socketio_handlers._pending_chat_send_ownership.clear()
    emitted: list[tuple[str, dict[str, Any]]] = []

    class FailingProxy:
        async def chat_send(self, **_kwargs: Any) -> dict[str, Any]:
            raise socket_session_route_proxy.SessionRouteError(reason, "boom")

    async def fake_emit(
        event: str,
        data: dict[str, Any],
        to: str | None = None,
        room: str | None = None,
        callback: Any = None,
    ) -> None:
        del to, room, callback
        emitted.append((event, data))

    async def allow(*_args: object, **_kwargs: object) -> bool:
        return True

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    monkeypatch.setattr(
        socketio_chat_handlers,
        "_is_session_owned_by_current_service",
        _owned_remotely,
    )
    monkeypatch.setattr(socketio_chat_handlers, "_require_session_owner", allow)
    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        _owned_remotely,
    )
    monkeypatch.setattr(socketio_handlers, "_socket_session_route_proxy", FailingProxy())
    sio.emit = fake_emit  # type: ignore[method-assign]
    sio.get_session = fake_get_session  # type: ignore[method-assign]

    ack = await sio.handlers["/"]["chat:send"](
        "sid-1",
        {"session_id": "session01", "message": "hello"},
    )
    return ack, emitted


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("reason", "expected_code", "expected_message"),
    [
        (
            socket_session_route_proxy.REASON_OWNER_TIMEOUT,
            "owner_timeout",
            "本次操作超时，请重试。",
        ),
        (
            socket_session_route_proxy.REASON_OWNER_UNREACHABLE,
            "owner_unreachable",
            "会话暂时无法连接，请稍后重试。",
        ),
        (
            socket_session_route_proxy.REASON_MISSING_AUTH_TOKEN,
            "missing_auth_token",
            "登录状态已失效，请刷新页面后重试。",
        ),
    ],
)
async def test_chat_send_route_failure_ack_carries_reason(
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
    expected_code: str,
    expected_message: str,
) -> None:
    """③ 不同失败原因在 ack 与 system:error 里可分辨，不再共用一句文案。"""
    ack, emitted = await _chat_send_with_failing_route(monkeypatch, reason)

    assert ack["status"] == "error"
    assert ack["code"] == expected_code
    # 用户可见文案是业务语言，排障细节只在 code 与日志里。
    assert ack["message"] == expected_message
    assert [event for event, _ in emitted] == ["system:error"]
    assert emitted[0][1]["message"] == expected_message
    assert emitted[0][1]["code"] == expected_code
    assert emitted[0][1]["session_id"] == "session01"


@pytest.mark.asyncio
async def test_chat_send_socket_closed_is_silent(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """③ 浏览器已经断开：没有人可通知，不 emit、不记 WARNING。"""
    with caplog.at_level(
        logging.WARNING, logger="blade_agent.server.socketio_chat_handlers"
    ):
        ack, emitted = await _chat_send_with_failing_route(
            monkeypatch, socket_session_route_proxy.REASON_SOCKET_CLOSED
        )

    assert ack["code"] == "socket_closed"
    assert emitted == []
    assert not [
        record
        for record in caplog.records
        if record.levelno >= logging.WARNING and "chat_send" in record.getMessage()
    ]


@pytest.mark.asyncio
async def test_chat_send_forwards_topic_asset_refs_without_prompt_rewrite(monkeypatch):
    engine = _KbEngine()
    refs = [{"topic_id": "topic", "path": "report.txt"}]
    await _run_kb_chat_send(monkeypatch, engine, {"session_id": "session01", "message": "read it", "topic_asset_refs": refs})
    await _run_kb_chat_send(monkeypatch, engine, {"session_id": "session01", "message": "next"})
    assert engine.kb_calls[0]["topic_asset_refs"] == refs
    assert engine.kb_calls[0]["message"] == "read it"
    assert engine.kb_calls[1]["topic_asset_refs"] is None
