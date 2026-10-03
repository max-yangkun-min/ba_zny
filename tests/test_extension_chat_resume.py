"""浏览器助手网页内确认（方案 B）：extension_chat /send 的 askuser_answer 续答契约。

阶段 6 高风险确认：桌宠在网页内回答挂起的 AskUserQuestion，走的是和 side panel 完全相同的
askuser_answer resume（同一 session、同一 engine.chat）。这里只针对路由的参数拼装与续答透传做
单元级契约测试，不拉起真实引擎。
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from blade_agent.host.runner_port import RunResult, RunState
from blade_agent.server.routes import extension_chat


class _FakeEngine:
    def __init__(self) -> None:
        self.chat_calls: list[dict] = []
        self.runner = SimpleNamespace(state=AsyncMock(return_value=RunState("sess-1")), stop=AsyncMock())
        self.session = SimpleNamespace(
            id="sess-1",
            user_id="u1",
            model=None,
            session_env={"BLADE_SESSION_SOURCE": "browser_extension"},
        )

    def get_session(self, _session_id: str):
        return self.session

    def update_session_model(self, _session_id: str, model: str) -> None:
        self.session.model = model

    async def chat(self, session_id: str, message, **kwargs):
        self.chat_calls.append({"session_id": session_id, "message": message, **kwargs})
        return RunResult(status="completed", finish_reason="stop")

    async def release_session_runtime_after_chat(self, _session_id: str) -> None:
        return None

    def stop(self, _session_id: str) -> bool:
        return True


class _FakeSio:
    async def emit(self, *_args, **_kwargs) -> None:
        return None


@pytest.fixture
def patched(monkeypatch):
    engine = _FakeEngine()
    bg: dict = {}

    async def fake_auth(_request, allow_query_token: bool = True):
        return SimpleNamespace(user_id="u1", token="tok")

    monkeypatch.setattr(extension_chat, "authenticate_request", fake_auth)
    monkeypatch.setattr(extension_chat, "get_engine", lambda: engine)
    monkeypatch.setattr(extension_chat, "get_background_sessions", lambda: bg)
    monkeypatch.setattr(extension_chat, "get_socketio_server", lambda: _FakeSio())
    monkeypatch.setattr(
        extension_chat, "validate_model_selection", lambda model, user_id=None: model
    )
    async def fake_registry_pat(_uid, bearer_token=None):
        return "pat"

    monkeypatch.setattr(
        extension_chat,
        "get_registry_pat_for_user_async",
        fake_registry_pat,
    )
    monkeypatch.setattr(extension_chat, "get_session_message_queue", lambda: SimpleNamespace(resume=AsyncMock(), on_run_finished=AsyncMock()))
    return engine, bg


async def _send(bg: dict, body: dict):
    request = SimpleNamespace()  # authenticate_request is patched, request itself is unused
    resp = await extension_chat.send_extension_chat(
        "sess-1", extension_chat.ExtensionChatSendRequest(**body), request
    )
    task = bg.get("sess-1")
    if task is not None:
        await task  # let the fire-and-forget _run() finish so chat() is recorded
    return resp


@pytest.mark.asyncio
async def test_resume_passes_askuser_answer_and_skips_safety_context(patched):
    engine, bg = patched
    answer = {"tool_call_id": "call-1", "selections": {"0": [0]}, "custom": {}}
    await _send(
        bg,
        {
            "message": "关于需要确认的问题，用户的回答如下：\n- 是否提交 -> 确认",
            "browser_safety_context": "[浏览器助手运行协议] 不应在续答时前置",
            "askuser_answer": answer,
        },
    )
    assert len(engine.chat_calls) == 1
    call = engine.chat_calls[0]
    assert call["askuser_answer"] == answer
    # 续答不前置运行协议：runtime 消息就是原始答案文本
    assert call["message"] == "关于需要确认的问题，用户的回答如下：\n- 是否提交 -> 确认"


@pytest.mark.asyncio
async def test_resume_allows_empty_message(patched):
    engine, bg = patched
    answer = {"tool_call_id": "call-2", "selections": {}, "custom": {"0": "取消"}}
    await _send(bg, {"message": "", "askuser_answer": answer})
    assert engine.chat_calls[0]["askuser_answer"] == answer


@pytest.mark.asyncio
async def test_fresh_task_uses_context_without_rewriting_user_message(patched):
    engine, bg = patched
    await _send(bg, {"message": "帮我填这个表", "browser_safety_context": "CTX"})
    call = engine.chat_calls[0]
    assert call["askuser_answer"] is None
    assert call["message"] == "帮我填这个表"
    assert call["app_runtime_note"] == "CTX"
    assert call["display_message"] == "帮我填这个表"


@pytest.mark.asyncio
async def test_empty_message_without_resume_is_rejected(patched):
    _engine, bg = patched
    with pytest.raises(HTTPException) as exc:
        await _send(bg, {"message": ""})
    assert exc.value.status_code == 422


@pytest.mark.asyncio
async def test_new_model_outside_effective_catalog_is_rejected(
    patched, monkeypatch: pytest.MonkeyPatch
):
    _engine, bg = patched
    monkeypatch.setattr(
        extension_chat,
        "validate_model_selection",
        lambda _model, _user_id=None: (_ for _ in ()).throw(ValueError("模型当前不可用")),
    )

    with pytest.raises(HTTPException) as exc:
        await _send(bg, {"message": "hello", "model": "unknown"})

    assert exc.value.status_code == 422
    assert bg == {}


@pytest.mark.asyncio
async def test_existing_session_model_is_resolved_by_engine_chat(patched):
    engine, bg = patched
    engine.session.model = "anthropic/claude-fable-5"

    await _send(bg, {"message": "hello"})

    assert engine.session.model == "anthropic/claude-fable-5"
    assert engine.chat_calls[0]["model_override"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("cancelled", [False, True], ids=["failure", "cancelled"])
async def test_observer_failure_does_not_send_fake_terminal_events(patched, monkeypatch, cancelled):
    engine, bg = patched
    sio = SimpleNamespace(emit=AsyncMock())
    monkeypatch.setattr(extension_chat, "get_socketio_server", lambda: sio)
    error = asyncio.CancelledError() if cancelled else RuntimeError("engine unavailable")
    engine.chat = AsyncMock(side_effect=error)
    engine.release_session_runtime_after_chat = AsyncMock()
    if cancelled:
        with pytest.raises(asyncio.CancelledError):
            await _send(bg, {"message": "hello"})
    else:
        await _send(bg, {"message": "hello"})
    assert all(call.args[0] != "chat:end" for call in sio.emit.await_args_list)
    if not cancelled:
        sio.emit.assert_awaited_once_with(
            "system:error", {"message": "engine unavailable", "session_id": "sess-1"},
            room="sess-1",
        )
    else:
        sio.emit.assert_not_awaited()
    engine.release_session_runtime_after_chat.assert_not_awaited()
    engine.runner.stop.assert_not_awaited()
    assert bg == {}


@pytest.mark.asyncio
async def test_browser_resume_uses_context_without_a_user_turn(patched):
    engine, bg = patched
    await _send(bg, {"message": None, "resume_browser": True, "browser_safety_context": "当前网页已变更，请重新读取后继续"})
    call = engine.chat_calls[0]
    assert call["message"] is None
    assert call["display_message"] is None
    assert call["app_runtime_note"] == "当前网页已变更，请重新读取后继续"
    assert call["askuser_answer"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [
    {"message": "伪造消息", "resume_browser": True, "browser_safety_context": "CTX"},
    {"message": None, "resume_browser": True},
    {"message": None, "resume_browser": True, "browser_safety_context": "CTX", "askuser_answer": {"tool_call_id": "a"}},
], ids=["user-message", "missing-context", "askuser-conflict"])
async def test_browser_resume_rejects_mixed_or_missing_context(patched, body):
    engine, bg = patched
    with pytest.raises(HTTPException) as exc:
        await _send(bg, body)
    assert exc.value.status_code == 422
    assert not engine.chat_calls


@pytest.mark.asyncio
async def test_browser_resume_holds_busy_slot_until_queue_handoff(patched, monkeypatch):
    engine, bg = patched
    events = []
    run_ids = []

    async def resume(session_id, *, dispatch):
        assert dispatch is False
        assert session_id in bg and not bg[session_id].done()
        events.append("resume")

    async def chat(*args, **kwargs):
        events.append("chat")
        run_ids.append(kwargs["run_id"])
        return RunResult(status="completed", finish_reason="stop")

    async def finish(session_id, **kwargs):
        assert session_id not in bg
        assert kwargs == {"run_id": run_ids[0], "status": "completed"}
        events.append("handoff")

    monkeypatch.setattr(engine, "chat", chat)
    monkeypatch.setattr(extension_chat, "get_session_message_queue", lambda: SimpleNamespace(resume=resume, on_run_finished=finish))
    await _send(bg, {"message": None, "resume_browser": True, "browser_safety_context": "page snapshot"})
    assert events == ["resume", "chat", "handoff"]


@pytest.mark.asyncio
async def test_cancelled_browser_resume_does_not_settle_active_queue(patched, monkeypatch):
    engine, bg = patched
    queue = SimpleNamespace(resume=AsyncMock(), on_run_finished=AsyncMock())
    started = asyncio.Event()

    async def chat(*args, **kwargs):
        started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(engine, "chat", chat)
    monkeypatch.setattr(extension_chat, "get_session_message_queue", lambda: queue)
    await extension_chat.send_extension_chat("sess-1", extension_chat.ExtensionChatSendRequest(message=None, resume_browser=True, browser_safety_context="page"), SimpleNamespace())
    task = bg["sess-1"]
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    queue.on_run_finished.assert_not_awaited()
    engine.runner.stop.assert_not_awaited()
    assert not bg
