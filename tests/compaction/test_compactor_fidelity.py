from __future__ import annotations

import asyncio

import pytest

from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host.llm import LLMProfile, OpenAICompatLLMClient
from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.sessions.compaction import CompactionConfig, Compactor
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.summarizer import Summarizer

from .conftest import CollectingEventHandler, InMemoryHistoryStore, MessageContextBuilder, load_fixture

FIXTURES = [
    "conversation_refactor.json",
    "conversation_debug.json",
    "conversation_long_tool.json",
]


def _build_real_llm() -> tuple[OpenAICompatLLMClient, LLMRequestConfig]:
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
    return OpenAICompatLLMClient(profile), LLMRequestConfig(
        model=profile.model,
        enable_thinking=False,
        context_window=profile.context_window,
    )


@pytest.mark.asyncio
@pytest.mark.compaction_online
@pytest.mark.parametrize("fixture_name", FIXTURES)
async def test_summary_preserves_critical_facts(tmp_path, fixture_name: str) -> None:
    llm, llm_config = _build_real_llm()
    fixture_data = load_fixture(fixture_name)
    store = InMemoryHistoryStore()
    for entry in fixture_data.entries:
        store.append(entry, branch_tip=entry.get("parent_id"))
    compactor = Compactor(
        history_store=store,
        context_builder=MessageContextBuilder(store),
        archiver=Archiver(tmp_path / fixture_name.replace(".json", "")),
        summarizer=Summarizer(llm, llm_config=llm_config),
        config=CompactionConfig(ratio=0.75, context_window=max(llm_config.context_window, 80_000)),
        event_handler=CollectingEventHandler(),
    )
    result = await compactor.run(
        session_id="session-online",
        branch_tip=store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )
    summary = store.entries(branch_tip=result.new_branch_tip)[-1]["message"]["content"]
    missing = [keyword for keyword in fixture_data.meta.get("must_preserve", []) if keyword not in summary]
    assert not missing, f"压缩丢失关键字：{missing}"
