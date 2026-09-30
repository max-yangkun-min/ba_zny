"""Plan review scheduling verified in the Go owner, not an injected tracker.

The old fake returned ``message.content`` as text-block arrays. Both production
Python and Go chat-completions clients expose response content as a string; that
fake-only output-conversion test is retired. Multimodal request input remains a
separate supported contract covered by the real model/history tests.
"""
from __future__ import annotations

import pytest

from tests._helpers.replay import run_go_context_test

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


async def test_agent_loop_skips_plan_review_on_normal_return_to_avoid_double_finalize():
    await run_go_context_test("^TestS1PlanReviewNormalReturnIsFinalizedOnce$")


async def test_agent_loop_schedules_plan_review_before_stop_hook_continue():
    await run_go_context_test("^TestS1PlanReviewBeforeStopHookContinuation$")


async def test_background_completion_wakes_reviewable_follow_up_run():
    # R2 now persists and schedules a separate background-completion run. The
    # removed Python same-run take/wait callback is not recreated. Preserve the
    # substantive completion input and one final plan review per ordinary run.
    await run_go_context_test("^Test(BackgroundCompletionWakesEndedRun|S1PlanReviewNormalReturnIsFinalizedOnce)$")
