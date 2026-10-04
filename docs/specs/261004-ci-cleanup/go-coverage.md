# Go 空壳的真实测试承接

以下名字逐一核对 main 900fa70df 的 Go 测试声明；执行结果由 validate-ba `go test ./...` 提供。子用例参数保持在 Go 源测试中，本 PR 未修改。

| 原 Python 行为 | Go package / 测试 |
|---|---|
| `tests/test_core_loop.py::test_agent_loop_sanitizes_malformed_tool_call_arguments_and_continues` | `./internal/runner/loop`: `TestS1MalformedToolArgumentsNeverExecute` |
| `tests/test_core_loop.py::test_agent_loop_executes_qwen35_inline_xml_tool_call` | `./internal/runner/loop`: `TestS1QwenInlineXMLCallsToolAndKeepsBlockOrder` |
| `tests/test_core_loop.py::test_agent_loop_emits_streaming_tool_call_argument_deltas` | `./internal/runner/llm`: `TestStreamPresentationMatchesSharedWire` |
| `tests/test_core_loop.py::test_agent_loop_emits_streaming_tool_call_argument_deltas` | `./internal/server`: `TestRunnerStreamPresentationMatchesFixtureAndREST` |
| `tests/test_core_loop.py::test_agent_loop_runs_multiple_fork_agents_in_parallel` | `./internal/runner/loop`: `TestParallelChildrenShareOrderedHistory` |
| `tests/test_core_loop.py::test_tool_ui_side_channel_is_preserved_without_entering_model_input` | `./internal/runner/loop`: `TestS1ToolUIIsDetachedFromModelInput` |
| `tests/test_core_loop.py::test_agent_loop_records_all_parallel_fork_results_before_pause` | `./internal/runner/loop`: `TestParallelChildPauseRestoresCompletedSibling` |
| `tests/test_core_loop.py::test_agent_loop_stops_sequential_tools_after_pause` | `./internal/runner/loop`: `TestPausePairsRemainingCallsWithoutExecutingThem` |
| `tests/test_core_loop.py::test_agent_loop_completes_after_tool_result` | `./internal/runner/loop`: `TestOrdinaryChatPersistsPairedSteps` |
| `tests/test_core_loop.py::test_forced_retry_replaces_core_conversation_without_rerunning_tools` | `./internal/runner/loop`: `TestS1OverflowRebuildsContextWithoutRerunningTools` |
| `tests/test_core_loop.py::test_agent_loop_emits_user_message_for_injected_pending_messages` | `./internal/runner/loop`: `TestS1QueuedSupplementReachesModelExactlyOnce` |
| `tests/test_core_loop.py::test_agent_loop_preserves_images_in_pending_user_messages` | `./internal/runner/loop`: `TestS1QueuedSupplementReachesModelExactlyOnce` |
| `tests/test_core_loop.py::test_agent_loop_answers_pending_message_after_final_response` | `./internal/runner/loop`: `TestS1QueuedSupplementReachesModelExactlyOnce` |
| `tests/test_core_loop.py::test_agent_loop_terminal_tool_stops_with_payload` | `./internal/runner/loop`: `TestInteractivePauseAndHeadlessTerminalPersistOutcomes` |
| `tests/test_core_loop.py::test_agent_loop_terminal_tool_completes_remaining_batch_tool_responses` | `./internal/runner/loop`: `TestS1TerminalPairsRemainingCallsWithoutDispatch` |
| `tests/test_core_loop.py::test_agent_loop_terminal_tool_completes_remaining_cross_batch_tool_responses` | `./internal/runner/loop`: `TestS1TerminalPairsRemainingCallsWithoutDispatch` |
| `tests/test_core_loop.py::test_agent_loop_terminal_tool_stops_with_error_payload` | `./internal/runner/loop`: `TestS1TerminalPairsRemainingCallsWithoutDispatch` |
| `tests/test_core_loop.py::test_agent_loop_terminal_tool_error_does_not_stop` | `./internal/runner/loop`: `TestS1TerminalPairsRemainingCallsWithoutDispatch` |
| `tests/test_core_loop.py::test_synthetic_interrupted_tool_message_persists_error_marker` | `./internal/runner/loop`: `TestPausePairsRemainingCallsWithoutExecutingThem` |
| `tests/test_core_loop.py::test_model_history_applies_durable_archive_after_tool_result` | `./internal/runner/loop`: `TestModelHistoryAppliesInlineArchiveReplacement` |
| `tests/test_core_loop.py::test_background_completion_is_durable_before_follow_up_run` | `./internal/runner`: `TestBackgroundClaimWritesInputBeforeNotificationMarker` |
| `tests/test_core_loop.py::test_background_completion_is_durable_before_follow_up_run` | `./internal/runner/loop`: `TestBackgroundCompletionWakesEndedRun` |
| `tests/test_core_loop.py::test_provider_normalization_and_background_input_preserve_history` | `./internal/runner/llm`: `TestNormalizeMessagesCleansImagesAndRepairsToolCalls` |
| `tests/test_core_loop.py::test_provider_normalization_and_background_input_preserve_history` | `./internal/runner/loop`: `TestBackgroundCompletionWakesEndedRun` |
| `tests/test_core_loop.py::test_agent_loop_emits_workspace_changed_when_tool_result_metadata_requests_it` | `./internal/runner/loop`: `TestS1FileChangeNotificationFollowsDurableToolResult` |
| `tests/test_core_loop.py::test_agent_loop_refreshes_system_prompt_after_workspace_change` | `./internal/runner/loop`: `TestS1CommittedWorkspaceRefreshesNextModelPrompt` |
| `tests/test_core_loop.py::test_agent_loop_moves_workspace_after_partial_shell_failure` | `./internal/runner/tools`: `TestBashRefreshesAuthoritativeCWDBeforeNextFileTool` |
| `tests/test_core_loop.py::test_agent_loop_does_not_move_workspace_for_file_change` | `./internal/runner/loop`: `TestS1FileChangeNotificationFollowsDurableToolResult` |
| `tests/test_core_loop.py::test_agent_loop_does_not_move_workspace_for_file_change` | `./internal/runner/tools`: `TestFileToolsResolveAfterCDAndGrepFiltersPaths` |
| `tests/test_core_loop.py::test_agent_loop_emits_llm_error_when_complete_raises` | `./internal/runner/loop`: `TestS1ContinuationFailureCreatesOwnFailedAssistant` |
| `tests/test_core_loop.py::test_agent_loop_persists_streamed_text_when_llm_fails` | `./internal/runner/loop`: `TestS1ProviderFailurePersistsStreamedAssistant` |
| `tests/test_core_loop.py::test_agent_loop_persists_tool_first_stream_block_order` | `./internal/runner/llm`: `TestStreamPresentationMatchesSharedWire` |
| `tests/test_core_loop.py::test_agent_loop_persists_tool_first_stream_block_order` | `./internal/server`: `TestRunnerStreamPresentationMatchesFixtureAndREST` |
| `tests/test_core_loop.py::test_agent_loop_persists_streamed_text_when_user_stops` | `./internal/runner/loop`: `TestS1ProviderPartialVariantsReachDurableHistory` |
| `tests/test_core_loop.py::test_agent_loop_discards_previous_attempt_after_stream_retry` | `./internal/runner/llm`: `TestStreamIdleRetryDiscardsAbandonedBlocksAndTiming` |
| `tests/test_core_loop.py::test_agent_loop_persists_streamed_reasoning_when_llm_fails` | `./internal/runner/loop`: `TestS1ProviderPartialVariantsReachDurableHistory` |
| `tests/test_core_loop.py::test_agent_loop_persists_tool_call_only_partial_when_llm_fails` | `./internal/runner/loop`: `TestS1ProviderPartialVariantsReachDurableHistory` |
| `tests/test_core_loop.py::test_real_tool_tracing_preserves_identity_with_bounded_payload` | `./internal/runner/loop`: `TestS1RealToolTracingPairsBoundedSuccessAndFailure` |
| `tests/test_core_loop.py::test_real_tool_failure_is_traced_and_loop_can_continue` | `./internal/runner/loop`: `TestS1RealToolTracingPairsBoundedSuccessAndFailure` |
| `tests/test_core_loop.py::test_agent_loop_updates_and_finalizes_plan_progress_tracker` | `./internal/runner/loop`: `TestS1PlanReviewNormalReturnIsFinalizedOnce`, `TestPlanProgressIsLoggedDuringRunAfterWorkspaceChange` |
| `tests/test_core_loop.py::test_agent_loop_injects_background_completion_reminder_before_next_turn` | `./internal/runner/loop`: `TestBackgroundCompletionWakesEndedRun` |
| `tests/test_orchestrator_compaction_retry.py::test_chat_orchestrator_does_not_retry_core_loop_after_provider_overflow` | `./internal/runner/loop`: `TestS1CompactionReusesFrozenOnceContext`, `TestProviderOverflowCompactsAndRetriesWithinPairedStep` |
| `tests/test_orchestrator_compaction_retry.py::test_chat_orchestrator_raises_clear_error_when_retry_still_overflows` | `./internal/runner/loop`: `TestS1ForcedRetryFailureAndCancellationStayInSameStep` |
| `tests/test_orchestrator_compaction_retry.py::test_forced_retry_compaction_propagates_cancellation` | `./internal/runner/compaction`: `TestS1CompactionCancellationBeforeCommitRollsBack` |
| `tests/test_orchestrator_compaction_retry.py::test_forced_retry_cancellation_marks_session_interrupted` | `./internal/runner/loop`: `TestS1ForcedRetryFailureAndCancellationStayInSameStep` |
| `tests/test_compaction_manual.py::test_manual_compaction_failure_after_ack_emits_one_terminal_event` | `./internal/runner/loop`: `TestS1ManualCompactionHasOneSanitizedTerminalNotification` |
| `tests/test_compaction_manual.py::test_manual_compaction_cancel_before_terminal_emits_abort` | `./internal/runner/loop`: `TestS1ManualCompactionHasOneSanitizedTerminalNotification` |
| `tests/test_compaction_manual.py::test_runner_state_exposes_real_lock_without_changing_business_status` | `./internal/server`: `TestS1RunnerStateReportsOwnedPreparationWithoutMutatingHistory`, `TestManualCompactionStateKeepsBusinessStatusAndSeparateTicket` |
| `tests/test_session_activity_lease.py::test_chat_capacity_covers_preparation_and_releases_on_exit` | `./internal/runner`: `TestCapacityCoversPreparationAndReleasesOnEveryExit` |
| `tests/test_fork_pause_resume.py::test_root_ask_answer_event_contains_persisted_id_and_normalized_data` | `./internal/server`: `TestS1RootAnswerKeepsPersistedIdentityAndStructuredData` |
| `tests/test_fork_pause_resume.py::test_root_tool_round_keeps_profile_frozen_within_run` | `./internal/runner/loop`: `TestS1RootToolRoundKeepsContextFrozen` |
| `tests/test_fork_pause_resume.py::test_fork_pause_resume_completes_child_then_parent` | `./internal/runner/loop`: `TestChildPauseRestoresFromHistory`, `TestParentHistorySnapshotExcludesContextAndPairsCalls` |
| `tests/test_fork_pause_resume.py::test_fork_pause_resume_supports_multiple_child_questions` | `./internal/runner/loop`: `TestParallelChildrenPauseAndAnswerInOrder`, `TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers` |
| `tests/test_fork_pause_resume.py::test_fork_resume_paused_emits_loop_child_pause_event` | `./internal/runner/loop`: `TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers` |
| `tests/test_fork_pause_resume.py::test_fork_resume_repause_keeps_frozen_dynamic_tool_snapshot` | `./internal/runner/loop`: `TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers` |
| `tests/test_fork_pause_resume.py::test_fork_pause_resume_keeps_answer_and_child_result_on_visible_history_branch` | `./internal/runner/loop`: `TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers` |
| `tests/test_fork_pause_resume.py::test_fork_pause_resume_expires_abandoned_answer_after_rewind` | `./internal/server`: `TestRecoverRunnerAnswerIgnoresRewoundAnswer`, `TestRunnerAnswerAfterRewindGetsNewRunID` |
| `tests/test_fork_pause_resume.py::test_fork_pause_resume_ignores_foreign_session_tool_call_id` | `./internal/server`: `TestS1AnswerRejectsForeignStaleAndMismatchedQuestionWithoutWrite` |
| `tests/test_fork_pause_resume.py::test_fork_pause_resume_rejects_stale_tool_call_id_while_child_pause_is_pending` | `./internal/server`: `TestS1AnswerRejectsForeignStaleAndMismatchedQuestionWithoutWrite` |
| `tests/test_fork_pause_resume.py::test_fork_pause_resume_restores_without_registry_and_rejects_legacy_question` | `./internal/runner/loop`: `TestChildPauseRestoresFromHistory` |
| `tests/test_fork_pause_resume.py::test_fork_pause_resume_restores_without_registry_and_rejects_legacy_question` | `./internal/server`: `TestRunnerAnswerKeepsOldChildQuestionExpired` |
| `tests/test_fork_pause_resume.py::test_fork_pause_resume_preserves_child_runtime_tool_snapshot` | `./internal/runner/loop`: `TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers` |
| `tests/test_fork_pause_resume.py::test_child_tool_snapshot_restores_serialized_dynamic_schemas` | `./internal/runner/loop`: `TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers` |
| `tests/test_core_loop_plan_review.py::test_agent_loop_skips_plan_review_on_normal_return_to_avoid_double_finalize` | `./internal/runner/loop`: `TestS1PlanReviewNormalReturnIsFinalizedOnce` |
| `tests/test_core_loop_plan_review.py::test_agent_loop_schedules_plan_review_before_stop_hook_continue` | `./internal/runner/loop`: `TestS1PlanReviewBeforeStopHookContinuation` |
| `tests/test_core_loop_plan_review.py::test_background_completion_wakes_reviewable_follow_up_run` | `./internal/runner/loop`: `TestS1PlanReviewNormalReturnIsFinalizedOnce`, `TestBackgroundCompletionWakesEndedRun` |
| `tests/test_compaction_abort.py::test_write_stage_cancel_rolls_back_temp_dir_and_preserves_history` | `./internal/runner/compaction`: `TestS1InlineArchiveFailureNeverCreatesSuccessBranch` |
| `tests/test_compaction_abort.py::test_write_stage_cancel_rolls_back_temp_dir_and_preserves_history` | `./internal/runner/compaction`: `TestS1CompactionCancellationBeforeCommitRollsBack` |
| `tests/test_compaction_abort.py::test_commit_failure_never_writes_selectable_success_branch` | `./internal/runner/compaction`: `TestS1ArchiveCommitFailureNeverPublishesSuccess` |
| `tests/test_compaction_abort.py::test_inline_archive_commit_failure_does_not_write_success_branch` | `./internal/runner/compaction`: `TestS1InlineArchiveFailureNeverCreatesSuccessBranch` |
| `tests/test_compaction_abort.py::test_summarize_stage_cancel_rolls_back_and_emits_abort` | `./internal/runner/compaction`: `TestS1CompactionCancellationBeforeCommitRollsBack` |
| `tests/test_compaction_abort.py::test_summarize_stage_cancel_rolls_back_and_emits_abort` | `./internal/runner/loop`: `TestS1ManualCompactionHasOneSanitizedTerminalNotification` |
| `tests/test_compaction_abort.py::test_exit_auto_compaction_cancel_keeps_chat_result_and_skips_compaction` | `./internal/runner/loop`: `TestS1ExitCompactionCancellationPreservesCompletedChat` |
| `tests/test_compaction_abort.py::test_cancel_pending_compaction_settles_manual_run` | `./internal/server`: `TestDestructiveMaintenanceCancelsManualCompactionTicket` |
| `tests/test_compaction_abort.py::test_cancel_pending_compaction_settles_manual_run` | `./internal/runner/loop`: `TestRewindCancelsLiveCompactionBeforeTruncation` |
| `tests/test_compaction_abort.py::test_exit_auto_compaction_skips_when_chat_is_paused` | `./internal/runner/loop`: `TestS1NoAutoCompactionAfterPauseOrEmpty` |
| `tests/test_compaction_abort.py::test_exit_auto_compaction_skips_failed_empty_response` | `./internal/runner/loop`: `TestS1NoAutoCompactionAfterPauseOrEmpty` |
| `tests/test_compaction_abort.py::test_cancel_does_not_increment_failure_counter` | `./internal/runner/compaction`: `TestS1CompactionCancellationBeforeCommitRollsBack` |
| `tests/test_core_loop_pause.py::test_agent_loop_stops_on_max_turns` | `./internal/runner/loop`: `TestS1RootMaxTurnsPersistsSummaryAndLimit` |
| `tests/test_core_loop_pause.py::test_agent_loop_pauses_on_configured_tool` | `./internal/runner/loop`: `TestInteractivePauseAndHeadlessTerminalPersistOutcomes` |
| `tests/test_core_loop_pause.py::test_agent_loop_pauses_when_tool_returns_pause_payload` | `./internal/runner/loop`: `TestChildPauseRestoresFromHistory` |
| `tests/test_core_loop_pause.py::test_agent_loop_preserves_pause_when_post_tool_hook_rewrites_output` | `./internal/runner/loop`: `TestS1PostToolRewritePreservesPauseAndImages` |
| `tests/test_core_loop_pause.py::test_agent_loop_preserves_extra_content_when_post_tool_hook_rewrites_output` | `./internal/runner/loop`: `TestS1PostToolRewritePreservesPauseAndImages` |
| `tests/test_core_loop_pause.py::test_agent_loop_propagates_cancelled_error` | `./internal/runner/loop`: `TestStopRunCancelsInflightLLMAndPairsStep` |
| `tests/test_core_loop_pause.py::test_agent_loop_persists_tool_reply_when_call_tool_cancelled` | `./internal/runner/loop`: `TestStopRunPairsInflightToolAsStopped` |
| `tests/test_core_loop_pause.py::test_agent_loop_turns_argument_parse_failure_into_tool_error` | `./internal/runner/loop`: `TestS1MalformedToolArgumentsNeverExecute` |
| `tests/test_orchestrator_compaction.py::test_chat_orchestrator_archives_large_tool_burst_before_second_llm_request` | `./internal/runner/loop`: `TestS1LargeToolBurstArchivedBeforeSecondRequest` |
| `tests/test_orchestrator_compaction.py::test_chat_orchestrator_compacts_existing_history_before_current_turn` | `./internal/runner/loop`: `TestS1PreRequestCompactionPolicy` |
| `tests/test_orchestrator_compaction.py::test_chat_orchestrator_does_not_run_compaction_when_disabled` | `./internal/runner/loop`: `TestS1PreRequestCompactionPolicy` |
| `tests/test_orchestrator_compaction.py::test_chat_orchestrator_skips_compaction_when_planning_is_active` | `./internal/runner/loop`: `TestS1PreRequestCompactionPolicy` |
| `host/tests/test_context_projection.py::test_forced_rehydrator_keeps_user_turn_context_after_tool_result` | `./internal/runner/loop`: `TestS1FrozenContextKeepsToolChain` |
| `host/tests/test_context_projection.py::test_forced_rehydrate_rebuilds_archive_only_tip_with_context_builder` | `./internal/runner/loop`: `TestS1FrozenContextKeepsToolChain` |
| `host/tests/test_context_injection_policy.py::test_once_is_rehydrated_without_reloading_within_the_same_loop` | `./internal/runner/loop`: `TestS1CompactionReusesFrozenOnceContext` |
