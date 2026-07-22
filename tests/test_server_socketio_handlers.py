from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from typing import Any

import pytest
import socketio

from blade_agent.core.events import emit
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext, ToolResult
from blade_agent.server.bridge import shared_viewer_room
from blade_agent.server import socketio_handlers
from blade_agent.server import socketio_chat_handlers
from blade_agent.server.socket_schemas import ChatEnd, ChatSend
from _core_loop_helpers import _FakeLLM, _tool_call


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


class _FakeEngine:
    def __init__(self, *, mode: str = "planning") -> None:
        self._mode = mode
        self.chat_calls: list[dict[str, object]] = []
        self.switch_mode_calls: list[tuple[str, str]] = []
        self.call_order: list[str] = []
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
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
    ) -> None:
        del event_handler, registry_token, model_override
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
        self.chat_calls.append(call)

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
    assert ChatEnd(status="completed", result={"answer": "ok"}).result == {"answer": "ok"}


@pytest.mark.asyncio
async def test_connect_rejects_client_without_sdk_identity() -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    with pytest.raises(ConnectionRefusedError) as caught:
        await sio.handlers["/"]["connect"]("sid-old-sdk", {}, {"token": "token"})

    detail = caught.value.args[0]
    assert detail["code"] == "sdk_version_mismatch"
    assert detail["client_sdk"] == "undeclared"
    assert "1.1.1" in detail["hint"]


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
        lambda _model: (_ for _ in ()).throw(ValueError("模型当前不可用")),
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
async def test_chat_send_passes_thinking_override(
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
            "message": "这轮关闭思考",
            "thinking_override": False,
        },
    )

    task = background_sessions["session01"]
    await task

    assert engine.chat_calls == [
        {
            "session_id": "session01",
            "message": "这轮关闭思考",
            "askuser_answer": None,
            "thinking_override": False,
        }
    ]


@pytest.mark.asyncio
async def test_chat_append_without_active_chat_downgrades_to_chat_send(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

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
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:append"](
        "sid-1",
        {"session_id": "session01", "message": "补充说明"},
    )

    task = background_sessions["session01"]
    await task

    assert len(engine.chat_calls) == 1
    assert engine.chat_calls[0]["message"] == "补充说明"
    assert not any(event == "system:error" for event, _ in emitted)


@pytest.mark.asyncio
async def test_chat_append_with_active_chat_queues_pending_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine(mode="executing")
    running = asyncio.get_running_loop().create_future()
    background_sessions: dict[str, object] = {"session01": running}
    emitted: list[tuple[str, dict[str, object]]] = []
    queued: list[tuple[str, str]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )
    monkeypatch.setattr(
        socketio_handlers,
        "append_pending_user_message",
        lambda session_id, message: queued.append((session_id, message)),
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

    await sio.handlers["/"]["chat:append"](
        "sid-1",
        {"session_id": "session01", "message": "补充说明"},
    )
    running.cancel()

    assert queued == [("session01", "补充说明")]
    assert engine.chat_calls == []
    assert any(event == "chat:append:ack" for event, _ in emitted)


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
    await asyncio.sleep(0)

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
    content_event = next(item for item in raw_events if item["type"] == "llm:content:delta")
    assert content_event["payload"]["content"].startswith("模型服务暂时不可用")
    assert "sk-test-secret" not in content_event["payload"]["content"]
    assert not any(event in {"turn:start", "turn:patch", "turn:end"} for event, _, _ in emitted)
    assert any(event == "system:error" for event, _data, _room in emitted)
    assert any(event == "chat:end" for event, _data, _room in emitted)
    stored_message = engine.history_store.entries()[-1]["message"]
    assert stored_message["role"] == "assistant"
    assert stored_message["_error"] is True
    assert "sk-test-secret" not in stored_message["content"]


@pytest.mark.asyncio
async def test_chat_send_api_starts_multiple_fork_agents_in_parallel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _ParallelForkEngine(_FakeEngine):
        def __init__(self) -> None:
            super().__init__(mode="executing")
            self.started: list[tuple[str, float]] = []
            self._sequence = 0
            self.session_manager = SimpleNamespace(next_sequence=self._next_sequence)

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

    started_at = time.monotonic()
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
    elapsed = time.monotonic() - started_at

    assert [item[0] for item in engine.started] == ["fork-frontend", "fork-backend"]
    assert abs(engine.started[0][1] - engine.started[1][1]) < 0.05
    assert elapsed < 0.35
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

    provisioned_user = SimpleNamespace(
        id="casdoor-user-1",
        username="alice",
        avatar_url="https://example.com/avatar.png",
    )
    fake_claims = SimpleNamespace(sub="casdoor-user-1")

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
        "verify_and_provision_cached",
        lambda token: _verify_and_provision(token, fake_claims, provisioned_user),
    )
    monkeypatch.setattr(
        socketio_handlers,
        "get_license_client",
        lambda: SimpleNamespace(require_valid_license=_allow_license),
    )

    async def fake_save_session(sid: str, session_data: dict[str, str]) -> None:
        saved_sessions.append((sid, session_data))

    sio.save_session = fake_save_session  # type: ignore[method-assign]

    connected = await sio.handlers["/"]["connect"](
        "sid-casdoor",
        {},
        _socket_auth("casdoor-token"),
    )

    assert connected is None
    assert len(saved_sessions) == 1
    sid, session_data = saved_sessions[0]
    assert sid == "sid-casdoor"
    assert session_data["user_id"] == "casdoor-user-1"
    assert session_data["username"] == "alice"
    assert session_data["registry_token"] is None
    assert session_data["access_host"] is None
    assert session_data["auth_token"] == "casdoor-token"
    assert isinstance(session_data["connected_at_monotonic"], float)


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

    assert entered_rooms == [("sid-viewer", shared_viewer_room("session01"))]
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

    from blade_agent.server.bridge import status_room

    assert left_rooms == [
        ("sid-viewer", "session01"),
        ("sid-viewer", shared_viewer_room("session01")),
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
        lambda session_id: (False, "http://localhost:8022"),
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
        lambda model: model,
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
