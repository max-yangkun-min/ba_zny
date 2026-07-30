from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host._engine_helpers import generate_conversation_followup
from blade_agent.host.llm.session_client import SessionScopedLLMClient
from blade_agent.host.memory.manager import MemoryManagerAgent, MemoryManagerContext
from blade_agent.host.sessions.compaction.summarizer import Summarizer


class RecordingLLM:
    default_model = "gateway/model"

    def __init__(self) -> None:
        self.configs: list[LLMRequestConfig] = []

    async def complete(self, messages, *, config=None, **kwargs):
        del messages, kwargs
        self.configs.append(config)
        return {"role": "assistant", "content": "完成"}


@pytest.mark.asyncio
async def test_all_session_llm_tasks_use_pat_and_user_id() -> None:
    inner = RecordingLLM()
    llm = SessionScopedLLMClient(inner, "user-pat", user_id="user-123")

    await llm.complete(
        [{"role": "user", "content": "普通对话"}],
        config=LLMRequestConfig(
            extra_headers={"x-user-id": "stale-user", "X-Trace-ID": "trace-1"}
        ),
    )
    await generate_conversation_followup(
        llm,
        [
            {"role": "user", "content": "用户问题"},
            {"role": "assistant", "content": "助手回答"},
        ],
        needs_title=True,
        llm_config=LLMRequestConfig(model="gateway/model"),
    )
    await Summarizer(
        llm,
        llm_config=LLMRequestConfig(model="gateway/model"),
    ).summarize(
        [{"role": "user", "content": "需要压缩的上下文"}],
        [],
        cancel_event=asyncio.Event(),
    )
    await MemoryManagerAgent(
        llm=llm,
        service=SimpleNamespace(),
        store=SimpleNamespace(),
        config=LLMRequestConfig(model="gateway/model"),
    ).run(
        MemoryManagerContext(
            session_id="session-1",
            user_id="user-123",
            messages=(),
        )
    )

    assert len(inner.configs) == 4
    assert all(config.api_key == "user-pat" for config in inner.configs)
    assert all(
        config.extra_headers["X-User-ID"] == "user-123"
        for config in inner.configs
    )
    assert "x-user-id" not in inner.configs[0].extra_headers
    assert inner.configs[0].extra_headers["X-Trace-ID"] == "trace-1"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("api_key", "headers"),
    [
        ("user-pat", None),
        ("", {"X-User-ID": "user-123"}),
    ],
)
async def test_current_user_requests_reject_partial_credentials(
    api_key: str,
    headers: dict[str, str] | None,
) -> None:
    from blade_agent.host.llm import LLMProfile, OpenAICompatLLMClient

    client = OpenAICompatLLMClient(
        LLMProfile(
            model="gateway/model",
            api_base="https://gateway.example/v1",
            api_key=api_key,
            model_auth_mode="current_user",
            extra_headers=headers or {},
        )
    )

    with pytest.raises(RuntimeError, match="访问令牌和 X-User-ID"):
        await client.complete([{"role": "user", "content": "hello"}])
