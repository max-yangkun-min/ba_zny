from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import AgentLoopResult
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
async def test_chat_orchestrator_persists_text_model_image_placeholder_display(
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

    await orchestrator.chat(
        ChatRequest(
            session_id="session-1",
            message=[
                {"type": "text", "text": "请看这张图"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,direct"},
                },
            ],
            model_override="text-model",
        )
    )

    stored_message = session_manager._history_store.entries()[1]["message"]
    display_content = stored_message["_display_content"]
    assert isinstance(display_content, list)
    assert display_content == [
        {"type": "text", "text": "请看这张图"},
        {
            "type": "text",
            "text": (
                "[图片未发送给模型: 直接上传的图片]\n"
                "原因: 当前模型不支持图片输入。图片已保存到工作区路径: 直接上传的图片"
            ),
        },
    ]
