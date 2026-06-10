"""Tests for ChatOrchestrator default_max_turns, split from test_orchestrator_chat.py."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import AgentLoopResult
from blade_agent.host.orchestrator import ChatOrchestrator, ChatRequest
from blade_agent.host.sessions.modes import ModeId, ModeSpec, ToolFilter
from test_orchestrator_chat import (
    _RecordingPromptBuilder,
    _RecordingSessionManager,
    _RecordingToolRegistry,
    _StubLLM,
)


@pytest.mark.asyncio
async def test_chat_orchestrator_uses_default_max_turns_for_default_mode_value(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    default_spec = ModeSpec(
        id=ModeId.EXECUTING,
        title="执行模式",
        tool_filter=ToolFilter(),
        pause_on_tools=frozenset({"builtin:AskUserQuestion"}),
        max_turns=300,
    )
    session_manager.mode_manager.spec = default_spec
    session_manager.mode_manager.specs[ModeId.EXECUTING] = default_spec
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        default_max_turns=42,
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert captured["max_turns"] == 42
    assert captured["context"].max_turns == 42
