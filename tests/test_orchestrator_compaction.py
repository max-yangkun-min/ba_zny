"""Pre-request compaction policy now executes in the actual Go owner.

These are the former ChatOrchestrator cases, with real history and archive IO
instead of monkeypatching a retired Python agent loop.
"""
from __future__ import annotations

import pytest
from blade_agent.host.llm import EngineConfig
from tests._helpers.replay import run_go_context_test

pytestmark = [pytest.mark.asyncio, pytest.mark.process]


async def test_chat_orchestrator_archives_large_tool_burst_before_second_llm_request():
    await run_go_context_test("^TestS1LargeToolBurstArchivedBeforeSecondRequest$")


async def test_chat_orchestrator_compacts_existing_history_before_current_turn():
    await run_go_context_test("^TestS1PreRequestCompactionPolicy$/^enabled$")


async def test_chat_orchestrator_does_not_run_compaction_when_disabled(monkeypatch):
    monkeypatch.setenv("COMPACTION_RATIO", "0")
    assert EngineConfig().compaction_ratio == 0
    await run_go_context_test("^TestS1PreRequestCompactionPolicy$/^disabled$")


async def test_chat_orchestrator_skips_compaction_when_planning_is_active():
    await run_go_context_test("^TestS1PreRequestCompactionPolicy$/^planning$")
