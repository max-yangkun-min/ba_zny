"""Archive rollback and cancellation invariants against real Go compaction."""
from __future__ import annotations

import pytest

from tests._helpers.replay import run_go_context_test

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


async def test_write_stage_cancel_rolls_back_temp_dir_and_preserves_history():
    await run_go_context_test("^TestS1InlineArchiveFailureNeverCreatesSuccessBranch$/cancel$", package="./internal/runner/compaction")
    await run_go_context_test("^TestS1CompactionCancellationBeforeCommitRollsBack$/summary-returned$", package="./internal/runner/compaction")


async def test_commit_failure_never_writes_selectable_success_branch():
    await run_go_context_test("^TestS1ArchiveCommitFailureNeverPublishesSuccess$", package="./internal/runner/compaction")


async def test_inline_archive_commit_failure_does_not_write_success_branch():
    await run_go_context_test("^TestS1InlineArchiveFailureNeverCreatesSuccessBranch$/(commit-error|append-error)$", package="./internal/runner/compaction")


async def test_summarize_stage_cancel_rolls_back_and_emits_abort():
    await run_go_context_test("^TestS1CompactionCancellationBeforeCommitRollsBack$/summary-error$", package="./internal/runner/compaction")
    await run_go_context_test("^TestS1ManualCompactionHasOneSanitizedTerminalNotification$/cancel$")


async def test_exit_auto_compaction_cancel_keeps_chat_result_and_skips_compaction():
    await run_go_context_test("^TestS1ExitCompactionCancellationPreservesCompletedChat$")


async def test_cancel_pending_compaction_settles_manual_run():
    # Destructive operations now cancel the exact maintenance ticket and join
    # its owner before mutation, not a process-local Python Task registry.
    await run_go_context_test("^TestDestructiveMaintenanceCancelsManualCompactionTicket$", package="./internal/server")
    await run_go_context_test("^TestRewindCancelsLiveCompactionBeforeTruncation$")


async def test_exit_auto_compaction_skips_when_chat_is_paused():
    await run_go_context_test("^TestS1NoAutoCompactionAfterPauseOrEmpty$/pause$")


async def test_exit_auto_compaction_skips_failed_empty_response():
    await run_go_context_test("^TestS1NoAutoCompactionAfterPauseOrEmpty$/empty$")


async def test_cancel_does_not_increment_failure_counter():
    await run_go_context_test("^TestS1CompactionCancellationBeforeCommitRollsBack$", package="./internal/runner/compaction")
