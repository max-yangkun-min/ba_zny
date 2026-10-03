"""Core runtime contracts now execute the real Go owner and provider stack.

Private Python callback/formatter tests retired with their implementation are
listed in S1-test-retirement-audit.md. Real command hooks, model response patches,
UI side channels, images, pause/terminal ordering and partial streams are retained.
These process tests intentionally require --run-process and a real Go toolchain.
"""
from __future__ import annotations

import pytest

from blade_agent.core.runtime.tool_arguments import _parse_arguments
from blade_agent.core.runtime.types import ToolResult
from tests._helpers.replay import run_go_context_test



def test_parse_arguments_extracts_json_from_wrapped_text() -> None:
    assert _parse_arguments(
        '这里是参数：\n{"text":"hello","count":1}\n以上是完整 JSON。',
        tool_name="Echo",
    ) == {"text": "hello", "count": 1}


def test_parse_arguments_repairs_tail_truncated_json() -> None:
    assert _parse_arguments('{"text":"hello"', tool_name="Echo") == {"text": "hello"}


def test_parse_arguments_keeps_invalid_mid_json_as_error() -> None:
    result = _parse_arguments('{"text" "hello"}', tool_name="Echo")

    assert isinstance(result, ToolResult)
    assert result.is_error is True
    assert "Invalid arguments for tool 'Echo'" in result.output


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_sanitizes_malformed_tool_call_arguments_and_continues() -> None:
    await run_go_context_test('^TestS1MalformedToolArgumentsNeverExecute$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_executes_qwen35_inline_xml_tool_call() -> None:
    await run_go_context_test('^TestS1QwenInlineXMLCallsToolAndKeepsBlockOrder$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_emits_streaming_tool_call_argument_deltas() -> None:
    await run_go_context_test('^TestStreamPresentationMatchesSharedWire$', package='./internal/runner/llm')
    await run_go_context_test('^TestRunnerStreamPresentationMatchesFixtureAndREST$', package='./internal/server')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_runs_multiple_fork_agents_in_parallel() -> None:
    await run_go_context_test('^TestParallelChildrenShareOrderedHistory$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_tool_ui_side_channel_is_preserved_without_entering_model_input() -> None:
    await run_go_context_test('^TestS1ToolUIIsDetachedFromModelInput$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_records_all_parallel_fork_results_before_pause() -> None:
    await run_go_context_test('^TestParallelChildPauseRestoresCompletedSibling$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_stops_sequential_tools_after_pause() -> None:
    await run_go_context_test('^TestPausePairsRemainingCallsWithoutExecutingThem$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_completes_after_tool_result() -> None:
    await run_go_context_test('^TestOrdinaryChatPersistsPairedSteps$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_forced_retry_replaces_core_conversation_without_rerunning_tools() -> None:
    await run_go_context_test('^TestS1OverflowRebuildsContextWithoutRerunningTools$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_emits_user_message_for_injected_pending_messages() -> None:
    await run_go_context_test('^TestS1QueuedSupplementReachesModelExactlyOnce$/text$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_preserves_images_in_pending_user_messages() -> None:
    await run_go_context_test('^TestS1QueuedSupplementReachesModelExactlyOnce$/images$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_answers_pending_message_after_final_response() -> None:
    await run_go_context_test('^TestS1QueuedSupplementReachesModelExactlyOnce$/after-final$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_stops_with_payload() -> None:
    await run_go_context_test('^TestInteractivePauseAndHeadlessTerminalPersistOutcomes$/headless$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_completes_remaining_batch_tool_responses() -> None:
    await run_go_context_test('^TestS1TerminalPairsRemainingCallsWithoutDispatch$/same-batch$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_completes_remaining_cross_batch_tool_responses() -> None:
    await run_go_context_test('^TestS1TerminalPairsRemainingCallsWithoutDispatch$/fork-after-terminal$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_stops_with_error_payload() -> None:
    await run_go_context_test('^TestS1TerminalPairsRemainingCallsWithoutDispatch$/submitted-error$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_terminal_tool_error_does_not_stop() -> None:
    await run_go_context_test('^TestS1TerminalPairsRemainingCallsWithoutDispatch$/tool-error$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_synthetic_interrupted_tool_message_persists_error_marker() -> None:
    await run_go_context_test('^TestPausePairsRemainingCallsWithoutExecutingThem$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_model_history_applies_durable_archive_after_tool_result() -> None:
    await run_go_context_test('^TestModelHistoryAppliesInlineArchiveReplacement$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_background_completion_is_durable_before_follow_up_run() -> None:
    await run_go_context_test('^TestBackgroundClaimWritesInputBeforeNotificationMarker$', package='./internal/runner')
    await run_go_context_test('^TestBackgroundCompletionWakesEndedRun$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_provider_normalization_and_background_input_preserve_history() -> None:
    await run_go_context_test('^TestNormalizeMessagesCleansImagesAndRepairsToolCalls$', package='./internal/runner/llm')
    await run_go_context_test('^TestBackgroundCompletionWakesEndedRun$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_emits_workspace_changed_when_tool_result_metadata_requests_it() -> None:
    await run_go_context_test('^TestS1FileChangeNotificationFollowsDurableToolResult$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_refreshes_system_prompt_after_workspace_change() -> None:
    await run_go_context_test('^TestS1CommittedWorkspaceRefreshesNextModelPrompt$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_moves_workspace_after_partial_shell_failure() -> None:
    await run_go_context_test('^TestBashRefreshesAuthoritativeCWDBeforeNextFileTool$', package='./internal/runner/tools')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_does_not_move_workspace_for_file_change() -> None:
    await run_go_context_test('^TestS1FileChangeNotificationFollowsDurableToolResult$', package='./internal/runner/loop')
    await run_go_context_test('^TestFileToolsResolveAfterCDAndGrepFiltersPaths$', package='./internal/runner/tools')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_emits_llm_error_when_complete_raises() -> None:
    await run_go_context_test('^TestS1ContinuationFailureCreatesOwnFailedAssistant$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_persists_streamed_text_when_llm_fails() -> None:
    await run_go_context_test('^TestS1ProviderFailurePersistsStreamedAssistant$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_persists_tool_first_stream_block_order() -> None:
    await run_go_context_test('^TestStreamPresentationMatchesSharedWire$', package='./internal/runner/llm')
    await run_go_context_test('^TestRunnerStreamPresentationMatchesFixtureAndREST$', package='./internal/server')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_persists_streamed_text_when_user_stops() -> None:
    await run_go_context_test('^TestS1ProviderPartialVariantsReachDurableHistory$/stopped-text$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_discards_previous_attempt_after_stream_retry() -> None:
    await run_go_context_test('^TestStreamIdleRetryDiscardsAbandonedBlocksAndTiming$', package='./internal/runner/llm')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_persists_streamed_reasoning_when_llm_fails() -> None:
    await run_go_context_test('^TestS1ProviderPartialVariantsReachDurableHistory$/reasoning-only$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_persists_tool_call_only_partial_when_llm_fails() -> None:
    await run_go_context_test('^TestS1ProviderPartialVariantsReachDurableHistory$/tool-only$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_real_tool_tracing_preserves_identity_with_bounded_payload() -> None:
    await run_go_context_test('^TestS1RealToolTracingPairsBoundedSuccessAndFailure$/success$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_real_tool_failure_is_traced_and_loop_can_continue() -> None:
    await run_go_context_test('^TestS1RealToolTracingPairsBoundedSuccessAndFailure$/failure$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_updates_and_finalizes_plan_progress_tracker() -> None:
    await run_go_context_test('^Test(PlanProgressIsLoggedDuringRunAfterWorkspaceChange|S1PlanReviewNormalReturnIsFinalizedOnce)$', package='./internal/runner/loop')


@pytest.mark.process
@pytest.mark.asyncio
async def test_agent_loop_injects_background_completion_reminder_before_next_turn() -> None:
    await run_go_context_test('^TestBackgroundCompletionWakesEndedRun$', package='./internal/runner/loop')
