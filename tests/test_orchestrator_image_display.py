from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import AgentLoopResult
from blade_agent.host.llm.session_client import SessionScopedLLMClient
from blade_agent.host.orchestrator import ChatOrchestrator, ChatRequest
from blade_agent.host.orchestrator.multimodal_policy import MultimodalPolicy

from .test_orchestrator_chat import (
    _RecordingMemoryStore,
    _RecordingPromptBuilder,
    _RecordingSessionManager,
    _RecordingSkillRegistry,
    _RecordingToolRegistry,
    _StubLLM,
)


@pytest.mark.asyncio
async def test_gateway_multimodal_policy_uses_session_api_key(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "done"})
        return AgentLoopResult(output="done", turns_used=1)

    async def fake_build_multimodal_policy_async(**kwargs: Any) -> MultimodalPolicy:
        captured["api_key"] = kwargs["llm_config"].api_key
        return MultimodalPolicy(
            model="gateway-model",
            supports_image_input=True,
            source="remote",
        )

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)
    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.build_multimodal_policy_async",
        fake_build_multimodal_policy_async,
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        session_llm_factory=lambda _session_id, _model: SessionScopedLLMClient(
            _StubLLM(),
            "session-pat",
        ),
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert captured["api_key"] == "session-pat"


@pytest.mark.asyncio
async def test_chat_orchestrator_preserves_image_assets_for_text_model(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(output="final-output", turns_used=1)

    async def fake_build_multimodal_policy_async(**kwargs: Any) -> MultimodalPolicy:
        del kwargs
        return MultimodalPolicy(
            model="text-model",
            supports_image_input=False,
            source="runtime",
        )

    class AnyMessageSkillRegistry(_RecordingSkillRegistry):
        def auto_search(
            self,
            message: Any,
            *,
            session_dir: Path | None = None,
            registry_token: str | None = None,
        ) -> list[Any]:
            del message, session_dir, registry_token
            return []

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)
    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.build_multimodal_policy_async",
        fake_build_multimodal_policy_async,
    )

    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=AnyMessageSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )

    from .test_image_assets import inline, picture
    image_part = inline(picture((32, 16)))
    await orchestrator.chat(
        ChatRequest(
            session_id="session-1",
            message=[
                {"type": "text", "text": "请看这张图"},
                image_part,
            ],
            model_override="text-model",
        )
    )

    stored_message = session_manager._history_store.entries()[1]["message"]
    display_content = stored_message["_display_content"]
    assert isinstance(display_content, list)
    assert display_content[0] == {"type": "text", "text": "请看这张图"}
    assert display_content[1]["image_url"]["url"].startswith("/api/sessions/session-1/media/")
    assert "data:image" not in str(stored_message)
