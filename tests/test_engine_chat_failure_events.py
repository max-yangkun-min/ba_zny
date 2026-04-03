from __future__ import annotations

from pathlib import Path

import pytest

import blade_agent.core.engine as engine_module
from blade_agent.core.config import EngineConfig
from blade_agent.core.engine import Engine
from blade_agent.core.hooks import HookResult
from blade_agent.core.models import SessionStatus


class _EventRecorder:
    def __init__(self) -> None:
        self.events = []

    def on_event(self, event) -> None:
        self.events.append(event)


@pytest.mark.asyncio
async def test_chat_failure_emits_failed_chat_end(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(engine_module, "check_llm_startup", lambda profile: None)

    async def failing_agent_loop(*args, **kwargs):
        raise RuntimeError("boom")

    monkeypatch.setattr(engine_module, "agent_loop", failing_agent_loop)

    engine = Engine(
        skills_path=tmp_path / "skills",
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
        event_handler=_EventRecorder(),
    )
    engine._skills_path.mkdir(parents=True, exist_ok=True)
    engine._workspace.mkdir(parents=True, exist_ok=True)

    recorder = _EventRecorder()
    engine.set_event_handler(recorder)

    session_id = engine.create_session("failure test")

    with pytest.raises(RuntimeError, match="boom"):
        await engine.chat(session_id, "trigger failure")

    session = engine.get_session(session_id)
    assert session is not None
    assert session.status == SessionStatus.FAILED

    event_types = [event.type for event in recorder.events]
    assert "system:error" in event_types
    assert "chat:end" in event_types

    error_event = next(event for event in recorder.events if event.type == "system:error")
    assert error_event.session_id == session_id
    assert error_event.payload["message"] == "boom"

    end_event = next(event for event in recorder.events if event.type == "chat:end")
    assert end_event.session_id == session_id
    assert end_event.payload["status"] == "failed"
    assert isinstance(end_event.payload["duration_ms"], int)


@pytest.mark.asyncio
async def test_chat_start_hook_deny_emits_completed_chat_end(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(engine_module, "check_llm_startup", lambda profile: None)

    engine = Engine(
        skills_path=tmp_path / "skills",
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
        event_handler=_EventRecorder(),
    )
    engine._skills_path.mkdir(parents=True, exist_ok=True)
    engine._workspace.mkdir(parents=True, exist_ok=True)

    recorder = _EventRecorder()
    engine.set_event_handler(recorder)

    async def deny_chat_start(*args, **kwargs):
        return HookResult(decision="deny", reason="blocked by hook")

    monkeypatch.setattr(type(engine._hook_runner), "has_hooks", property(lambda self: True))
    monkeypatch.setattr(engine._hook_runner, "check_chat_start", deny_chat_start)

    session_id = engine.create_session("hook deny test")
    result = await engine.chat(session_id, "trigger deny")

    assert result == "blocked by hook"

    session = engine.get_session(session_id)
    assert session is not None
    assert session.status == SessionStatus.COMPLETED

    end_event = next(event for event in recorder.events if event.type == "chat:end")
    assert end_event.session_id == session_id
    assert end_event.payload["status"] == "completed"
    assert end_event.payload["duration_ms"] == 0
