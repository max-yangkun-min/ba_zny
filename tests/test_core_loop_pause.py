"""Pause and cancellation contracts now execute the owning Go runner.

The four former ``tool_approval=_StaticApproval(...)`` tests exercised only an
injected Python callback. Production Engine/Server never injected that callback;
S1 retires it together with the Python loop. Real command hooks and interactive
AskUserQuestion pauses remain covered below. No approval capability is replaced
with a success stub or silently implemented by these tests.
"""
from __future__ import annotations

import pytest

from tests._helpers.replay import run_go_context_test

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


async def test_agent_loop_stops_on_max_turns() -> None:
    # The durable limit, tool count, summary evidence and failed/max_turns outcome
    # replace the old Python LoopResult and private summary formatter layout.
    await run_go_context_test("^TestS1RootMaxTurnsPersistsSummaryAndLimit$")


async def test_agent_loop_pauses_on_configured_tool() -> None:
    # AskUserQuestion and ExitPlanMode now declare pause in the tool result.
    await run_go_context_test("^TestInteractivePauseAndHeadlessTerminalPersistOutcomes$/(question|plan_confirmation)$")


async def test_agent_loop_pauses_when_tool_returns_pause_payload() -> None:
    await run_go_context_test("^TestChildPauseRestoresFromHistory$")


async def test_agent_loop_preserves_pause_when_post_tool_hook_rewrites_output() -> None:
    await run_go_context_test("^TestS1PostToolRewritePreservesPauseAndImages$/pause$")


async def test_agent_loop_preserves_extra_content_when_post_tool_hook_rewrites_output() -> None:
    await run_go_context_test("^TestS1PostToolRewritePreservesPauseAndImages$/images$")


async def test_agent_loop_propagates_cancelled_error() -> None:
    # Cancellation crosses a run transport now: the owning worker pairs the
    # interrupted step and writes user_stop rather than throwing into Python.
    await run_go_context_test("^TestStopRunCancelsInflightLLMAndPairsStep$")


async def test_agent_loop_persists_tool_reply_when_call_tool_cancelled() -> None:
    await run_go_context_test("^TestStopRunPairsInflightToolAsStopped$")


async def test_agent_loop_turns_argument_parse_failure_into_tool_error() -> None:
    await run_go_context_test("^TestS1MalformedToolArgumentsNeverExecute$")
