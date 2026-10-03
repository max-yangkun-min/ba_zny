"""Overflow retry remains inside one Go step, never restarting chat ownership."""
from __future__ import annotations

import pytest
from tests._helpers.replay import run_go_context_test

pytestmark = [pytest.mark.asyncio, pytest.mark.process]


async def test_chat_orchestrator_does_not_retry_core_loop_after_provider_overflow():
    # The LLM request is retried after compaction, but run_start/user/step_start
    # remain single and frozen Context is rehydrated without refetching.
    await run_go_context_test("^Test(ProviderOverflowCompactsAndRetriesWithinPairedStep|S1CompactionReusesFrozenOnceContext)$")


async def test_chat_orchestrator_raises_clear_error_when_retry_still_overflows():
    await run_go_context_test("^TestS1ForcedRetryFailureAndCancellationStayInSameStep$/^overflow$")


async def test_forced_retry_compaction_propagates_cancellation():
    await run_go_context_test("^TestS1CompactionCancellationBeforeCommitRollsBack$", package="./internal/runner/compaction")


async def test_forced_retry_cancellation_marks_session_interrupted():
    await run_go_context_test("^TestS1ForcedRetryFailureAndCancellationStayInSameStep$/^cancel-forced$")
