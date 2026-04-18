from __future__ import annotations

import asyncio

import pytest

from blade_agent.host.llm import LLMProfile, OpenAICompatLLMClient
from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.sessions.compaction import CompactionConfig, Compactor
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.summarizer import Summarizer

from .conftest import CollectingEventHandler, InMemoryHistoryStore, MessageContextBuilder, load_fixture


def _build_real_llm() -> OpenAICompatLLMClient:
    config = EngineConfig()
    if not config.model or not config.base_url:
        pytest.skip("缺少在线 LLM 配置")
    profile = LLMProfile(
        model=config.model,
        api_base=config.base_url,
        api_key=config.api_key,
        enable_thinking=False,
        context_window=config.context_window,
        supports_vision=config.supports_vision,
    )
    return OpenAICompatLLMClient(profile)


@pytest.mark.asyncio
@pytest.mark.compaction_online
@pytest.mark.parametrize(
    ("fixture_name", "probe_questions"),
    [
        (
            "conversation_refactor.json",
            [("用户最初要处理哪个模块？", ["history.py", "JsonlHistoryStore"])],
        ),
        (
            "conversation_debug.json",
            [("当前主要错误是什么？", ["HTTP 500", "socket timeout"])],
        ),
        (
            "conversation_long_tool.json",
            [("有哪些归档文件需要回读？", ["archive/", ".json"])],
        ),
    ],
)
async def test_llm_can_answer_after_compaction(tmp_path, fixture_name: str, probe_questions) -> None:
    llm = _build_real_llm()
    fixture_data = load_fixture(fixture_name)
    store = InMemoryHistoryStore()
    for entry in fixture_data.entries:
        store.append(entry, branch_tip=entry.get("parent_id"))
    compactor = Compactor(
        history_store=store,
        context_builder=MessageContextBuilder(store),
        archiver=Archiver(tmp_path / fixture_name.replace(".json", "")),
        summarizer=Summarizer(llm),
        config=CompactionConfig(ratio=0.75, context_window=128_000),
        event_handler=CollectingEventHandler(),
    )
    result = await compactor.run(
        session_id="session-online",
        branch_tip=store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )
    llm_context = MessageContextBuilder(store).build_llm_context(branch_tip=result.new_branch_tip)
    for question, expected_keywords in probe_questions:
        answer = await llm.complete(llm_context + [{"role": "user", "content": question}])
        text = str(answer.get("content", ""))
        for keyword in expected_keywords:
            assert keyword in text
