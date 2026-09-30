"""Retained chat semantics at query/port boundaries and the actual Go owner.

Go execution tests are explicit process tests. The old Python execution driver
and its process-local pending registries are not recreated by these fixtures.
"""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from blade_agent.core.events import Event
from blade_agent.host.llm import EngineConfig
from blade_agent.host.llm.config import LLMProfile
from blade_agent.host.memory import LexicalMemoryService, MemoryStore
from blade_agent.host.orchestrator import PromptBuilder
from blade_agent.host.runner_port import RunResult, RunState, RunTicket
from blade_agent.host.sessions import SessionManager, ModeId, ModeSpec
from blade_agent.host.skills.registry import SkillMeta
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION
from blade_agent.host.tool_host import SubmitResultToolProvider, build_submit_result_spec
from blade_agent.host.tool_host.headless import HEADLESS_RESULT_DESCRIPTION
from blade_agent.host.user_profile import UserProfileProvider
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine,
    run_go_context_turn,
)


class _RecordingEventHandler:
    # Kept as a small shared event recorder for fork contract tests.
    def __init__(self):
        self.events: list[Event] = []

    def on_event(self, event):
        self.events.append(event)


@pytest.fixture
def chat_query(monkeypatch, tmp_path, offline_model_metadata):
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("session-1", "intent", user_id="user-1", memory_enabled=False)
    engine = make_context_engine(tmp_path, manager)
    engine.apply_model_configs([EngineConfig(model="test-model", model_auth_mode="none", supports_vision=False)], default_model="test-model")
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda sid: None))
    monkeypatch.setattr(deps, "compose_blade_cli_env", lambda *args, **kwargs: {})
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    engine.ensure_user_home_async = AsyncMock()
    result = RunResult(status="completed", finish_reason="completed", output="done", duration_ms=12)
    runner = SimpleNamespace(
        submit=AsyncMock(side_effect=lambda req, **kw: RunTicket(req.session_id, req.run_id or "run-1")),
        answer=AsyncMock(side_effect=lambda req, ans, **kw: RunTicket(req.session_id, req.run_id or "run-1")),
        observe_start=AsyncMock(return_value=RunState("session-1", "run-1", "running")),
        observe_end=AsyncMock(return_value=result),
        state=AsyncMock(return_value=RunState("session-1", "run-1", "running")),
        stop=AsyncMock(),
    )
    engine.set_runner(runner)
    return SimpleNamespace(engine=engine, manager=manager, runner=runner, sid="session-1", root=tmp_path)


def _lookup(fixture, **kwargs):
    return internal_runner.RunLookup(session_id=fixture.sid, user_id="user-1", input=internal_runner.ChatInput(message="hello", **kwargs))


async def _go_test(pattern: str, package="./internal/runner/loop"):
    """Only called by explicitly process-marked tests; fail if no test matched."""
    from blade_agent.host.sandbox._docker_helpers import resolve_go_binary
    go = resolve_go_binary()
    assert go is not None, "Go toolchain is required"
    process = await asyncio.create_subprocess_exec(
        str(go), "test", "-v", package, "-run", pattern, "-count=1",
        cwd=Path(__file__).parents[1] / "ba", stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), 120)
        output = stdout.decode() + stderr.decode()
        assert process.returncode == 0, output
        assert "=== RUN" in output, f"no Go regression matched {pattern}: {output}"
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


def test_submit_result_spec_injects_err_msg_for_schema() -> None:
    spec = build_submit_result_spec(
        {
            "type": "object",
            "properties": {"answer": {"type": "integer"}},
            "required": ["answer"],
        }
    )

    assert spec.name == "submit_result"
    assert spec.parameters["properties"]["answer"] == {"type": "integer"}
    assert spec.parameters["properties"]["err_msg"]["type"] == "string"
    assert spec.parameters["properties"]["description"]["type"] == "string"
    assert spec.parameters["required"] == ["answer", "description", "err_msg"]


def test_submit_result_spec_defaults_to_text_result() -> None:
    spec = build_submit_result_spec()

    assert spec.parameters["properties"]["result"]["type"] == "string"
    assert spec.parameters["properties"]["err_msg"]["type"] == "string"
    assert spec.parameters["properties"]["description"]["type"] == "string"
    assert spec.parameters["required"] == ["result", "description", "err_msg"]


@pytest.mark.asyncio
async def test_submit_result_provider_validates_required_and_types() -> None:
    provider = SubmitResultToolProvider(
        {
            "type": "object",
            "properties": {"answer": {"type": "integer"}},
            "required": ["answer"],
        }
    )

    missing = await provider.call_tool(
        "submit_result",
        {"err_msg": "", "description": "测试"},
        context=SimpleNamespace(),
    )
    failed_submission = await provider.call_tool(
        "submit_result",
        {"err_msg": "原因"},
        context=SimpleNamespace(),
    )
    failed_submission_with_bad_business_field = await provider.call_tool(
        "submit_result",
        {"answer": None, "err_msg": "原因"},
        context=SimpleNamespace(),
    )
    missing_err_msg = await provider.call_tool(
        "submit_result",
        {},
        context=SimpleNamespace(),
    )
    wrong_type = await provider.call_tool(
        "submit_result",
        {"answer": "42", "err_msg": "", "description": "测试"},
        context=SimpleNamespace(),
    )
    ok = await provider.call_tool(
        "submit_result",
        {"answer": 42, "err_msg": "", "description": "测试完成"},
        context=SimpleNamespace(),
    )

    assert missing.is_error is True
    assert failed_submission.is_error is False
    assert failed_submission_with_bad_business_field.is_error is False
    assert missing_err_msg.is_error is True
    assert wrong_type.is_error is True
    assert ok.is_error is False


def test_prompt_builder_adds_headless_constraint_before_date() -> None:
    prompt = PromptBuilder().build_prompt(
        mode=ModeSpec(id=ModeId.EXECUTING, title="执行模式"),
        headless=True,
        output_schema={"type": "object", "properties": {"answer": {"type": "string"}}},
        today=datetime(2026, 5, 29, tzinfo=timezone.utc).date(),
    )

    assert "<headless-mode>" in prompt.system_prompt
    assert "必须调用 submit_result 工具" in prompt.system_prompt
    assert HEADLESS_RESULT_DESCRIPTION in prompt.system_prompt
    assert TOOL_INTENT_DESCRIPTION not in prompt.system_prompt
    assert "5-10 个字的最终结论" not in prompt.system_prompt
    assert "# currentDate" not in prompt.system_prompt


def test_prompt_builder_shows_headless_tool_by_llm_name() -> None:
    prompt = PromptBuilder().build_prompt(
        mode=ModeSpec(id=ModeId.EXECUTING, title="执行模式"),
        tools=[build_submit_result_spec()],
        headless=True,
    )

    assert "`submit_result`" in prompt.system_prompt
    assert "headless__submit_result" not in prompt.system_prompt
    assert "不包括 `submit_result.description` 等结果摘要字段" in prompt.system_prompt
    assert HEADLESS_RESULT_DESCRIPTION in prompt.system_prompt


@pytest.mark.asyncio
async def test_tracker_current_user_profile_uses_session_credentials(chat_query, monkeypatch):
    f = chat_query
    f.engine._plan_progress_profile = LLMProfile(model="tracker", api_key="startup-key", model_auth_mode="current_user")
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=lambda uid: "session-pat" if uid == "user-1" else None))
    credential = await internal_runner.get_credential(_lookup(f), engine=f.engine)
    assert credential["plan_llm_api_key"] == "session-pat"
    assert credential["plan_llm_headers"]["X-User-ID"] == "user-1"


@pytest.mark.asyncio
@pytest.mark.process
async def test_real_runner_preserves_context_and_user_message(chat_query, monkeypatch, go_replay_baseline_binary):
    f = chat_query
    f.manager.index.update_memory_enabled(f.sid, True)
    memory = MemoryStore(f.root / "memory.db")
    memory_id = memory.add(type="feedback", content="先核对报告里的证据", source_session="past", user_id="user-1")
    f.engine._memory_store = memory
    f.engine._memory_service = LexicalMemoryService(store=memory)
    f.engine.apply_model_configs([
        EngineConfig(model="test-model", model_auth_mode="none", supports_vision=False),
        EngineConfig(model="override-model", model_auth_mode="none", supports_vision=False),
    ], default_model="test-model")
    search = Mock(return_value=[SkillMeta(skill_id="remote-skill", description="Report evidence", local=False)])
    monkeypatch.setattr(f.engine.skill_registry, "auto_search", search)
    assert f.engine.get_session(f.sid).memory_enabled is True
    assert memory.list_for_injection(user_id="user-1", skill_name=None)[1]
    f.engine._user_profile_provider = UserProfileProvider(lambda uid: {"work_identity": "法务"}, ttl_seconds=0)
    workspace = f.manager.sandbox_workspace_for_session(f.sid)
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "brief.txt").write_text("customer context", encoding="utf-8")
    f.engine._resolve_session_access_host = lambda sid: SimpleNamespace(scheme="https", host="agent.example.com", port=8443)
    result = await run_go_context_turn(f.engine, go_replay_baseline_binary, f.sid, "请核对报告", "final-output", monkeypatch,
                                       run_input={"model_override": "override-model", "thinking_override": False, "reasoning_level_override": "high"})
    records = result["records"]
    start = next(record for record in records if record["kind"] == "run_start")
    assert start["run_spec"]["model"] == "override-model"
    assert start["run_spec"]["provider"]["model"] == "override-model"
    assert start["run_spec"]["thinking_override"] is False
    assert start["run_spec"]["reasoning_level_override"] == "high"
    assert records[-1]["status"] == "completed"
    users = [record["message"] for record in records if record.get("message", {}).get("role") == "user" and record["kind"] == "message"]
    assert users[-1]["content"] == users[-1]["_display_content"] == "请核对报告"
    context = json.dumps([record for record in records if record["kind"] == "context"], ensure_ascii=False)
    assert "brief.txt" in context and "法务" in context
    assert "先核对报告里的证据" in context
    assert "remote-skill" in context
    search.assert_called_once()
    assert search.call_args.args[0] == "请核对报告"
    assert "法务" not in json.dumps(users, ensure_ascii=False)
    assert "remote-skill" not in json.dumps(users, ensure_ascii=False)
    assert "final-output" in json.dumps(records, ensure_ascii=False)
    assert sum(record["kind"] == "run_end" for record in records) == 1
    # The Consumer commits hit_count and first initiator atomically, after this
    # actual step receipt (TestRunnerInitiatorAndMemoryHitsCommitOnlyWithConsumption).
    step = next(record for record in records if record["kind"] == "step_start")
    assert step["memory_hit_ids"] == [memory_id]


@pytest.mark.asyncio
async def test_chat_orchestrator_headless_wires_tools_and_result(chat_query):
    f = chat_query
    schema = {"type": "object", "properties": {"answer": {"type": "integer"}}, "required": ["answer"]}
    spec, prompt = internal_runner._run_spec_and_prompt(f.engine, _lookup(f, headless=True, output_schema=schema))
    assert spec["headless"] is True
    assert spec["tool_names"]["submit_result"] == "headless:submit_result"
    assert "builtin:AskUserQuestion" not in spec["tool_names"].values()
    assert "fork:Agent" not in spec["tool_names"].values()
    assert "必须调用 submit_result" in prompt.system_prompt
    assert "headless__submit_result" not in prompt.system_prompt
    returned = RunResult(status="completed", finish_reason="terminal_tool", structured_result={"answer": 42, "err_msg": "\n"})
    f.runner.observe_end.return_value = returned
    assert await f.engine.chat(f.sid, "hello", headless=True, output_schema=schema) is returned
    assert f.runner.submit.await_args.args[0].input["output_schema"] == schema


@pytest.mark.asyncio
async def test_chat_orchestrator_headless_forces_executing_mode(chat_query):
    f = chat_query
    f.engine.enter_planning_mode(f.sid)
    assert str(f.engine.get_mode(f.sid)) == "planning"
    before = f.manager.history_store(f.sid).all_entries()
    spec, prompt = internal_runner._run_spec_and_prompt(f.engine, _lookup(f, headless=True))
    assert spec["mode"] == "executing"
    assert spec["tools"] and "fork:Agent" not in spec["tool_names"].values()
    assert "<headless-mode>" in prompt.system_prompt
    assert f.manager.history_store(f.sid).all_entries() == before
    assert str(f.engine.get_mode(f.sid)) == "planning"


@pytest.mark.asyncio
async def test_chat_orchestrator_skips_auto_search_when_registry_disabled(chat_query):
    f = chat_query
    services = f.engine.runtime_services._build_context_services(session_id=f.sid, user_workspace=f.manager.user_workspace(f.sid),
                                                                  message="hello", registry_allowed=False)
    assert services.skill_recommendations is None


@pytest.mark.asyncio
@pytest.mark.process
async def test_runner_history_retains_complete_interaction(chat_query, monkeypatch, go_replay_baseline_binary):
    f = chat_query
    result = await run_go_context_turn(f.engine, go_replay_baseline_binary, f.sid, "run child", "assistant-output", monkeypatch, child=True)
    messages = [record["message"] for record in result["records"] if record["kind"] == "message"]
    assert any(message["role"] == "user" and message["content"] == "run child" for message in messages)
    assert any(message["role"] == "assistant" and message["content"] == "assistant-output" for message in messages)
    calls = {call["id"] for message in messages for call in message.get("tool_calls", [])}
    assert any(message["role"] == "tool" and message["tool_call_id"] in calls for message in messages)
    # R4 consumes this durable interaction snapshot; RunResult has no local pending tuple.


@pytest.mark.asyncio
async def test_plan_progress_credentials_are_frozen_separately(chat_query):
    f = chat_query
    f.engine._plan_progress_profile = LLMProfile(model="fast-model", api_key="tracker-secret", model_auth_mode="fixed_key", max_tokens=512)
    spec = internal_runner._run_spec(f.engine, _lookup(f))
    credentials = await internal_runner.get_credential(_lookup(f), engine=f.engine)
    assert spec["plan_progress_provider"]["model"] == "fast-model"
    assert spec["plan_progress_provider"]["max_tokens"] == 512
    assert credentials["plan_llm_api_key"] == "tracker-secret"
    assert "tracker-secret" not in json.dumps(spec)
    # Go tracing records bounded run/session metadata instead of Python callback objects.


@pytest.mark.asyncio
async def test_chat_orchestrator_clears_plan_tracker_on_pre_loop_failure(chat_query):
    f = chat_query
    before = f.manager.history_store(f.sid).all_entries()
    f.runner.submit.side_effect = ValueError("prepare failed")
    with pytest.raises(ValueError, match="prepare failed"):
        await f.engine.chat(f.sid, "hello")
    assert f.engine._get_plan_tracker(f.sid) is None
    f.runner.observe_end.assert_not_awaited()
    assert f.manager.history_store(f.sid).all_entries() == before


@pytest.mark.asyncio
async def test_chat_orchestrator_passes_planning_mode_into_tool_context(chat_query):
    f = chat_query
    f.engine.enter_planning_mode(f.sid)
    spec = internal_runner._run_spec(f.engine, _lookup(f))
    assert spec["mode"] == "planning"
    assert str(f.engine.get_mode(f.sid)) == "planning"


@pytest.mark.asyncio
async def test_chat_orchestrator_stop_cancels_only_target_session(chat_query):
    f = chat_query
    f.runner.state.side_effect = lambda sid: RunState(sid, "run-a" if sid == f.sid else "run-b", "running")
    assert await f.engine.stop(f.sid)
    f.runner.stop.assert_awaited_once_with(RunTicket(f.sid, "run-a"))
    assert (await f.runner.state("other")).ticket == RunTicket("other", "run-b")
    # Targeted command execution is verified by TestStopRunCancelsInflightLLMAndPairsStep.


@pytest.mark.asyncio
async def test_server_shutdown_detaches_observers_without_interrupting_runs(chat_query, monkeypatch):
    from blade_agent.server import app as application
    f = chat_query
    before = f.manager.index.get(f.sid).status
    first = asyncio.create_task(asyncio.Event().wait())
    second = asyncio.create_task(asyncio.Event().wait())
    monkeypatch.setattr(application, "get_background_sessions", lambda: {f.sid: first, "other": second})
    await application._shutdown_active_chats(f.engine)
    assert first.done() and second.done()
    f.runner.stop.assert_not_awaited()
    assert f.manager.index.get(f.sid).status == before


@pytest.mark.asyncio
async def test_chat_without_user_message_skips_memory_recall(chat_query):
    f = chat_query
    f.engine._memory_store = SimpleNamespace(list_for_injection=Mock(side_effect=AssertionError("continuation must not recall memory")))
    services = f.engine.runtime_services._build_context_services(session_id=f.sid, user_workspace=f.manager.user_workspace(f.sid),
                                                                  user_id="user-1", message=None, memory_enabled=True)
    assert services.memory_recall is None
    f.engine._memory_store.list_for_injection.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.process
@pytest.mark.parametrize("start_reason", ["user", "background", "background-completion"])
async def test_background_wake_source_survives_live_event_and_history(chat_query, monkeypatch, go_replay_baseline_binary, start_reason):
    f = chat_query
    if start_reason == "background-completion":
        # The Go background scanner is the only producer of completion input.
        # Its real append path is different from an arbitrary user's text.
        await _go_test("^TestBackgroundCompletionWakesEndedRun$")
        await _go_test("^TestBackgroundCompletionEventCarriesPublicSnapshotFields$", "./internal/runner")
        return
    prompt = "<system-notification>后台任务已结束</system-notification>"
    result = await run_go_context_turn(f.engine, go_replay_baseline_binary, f.sid, prompt, "done", monkeypatch, run_input={"start_reason": start_reason})
    entry = next(record for record in result["records"] if record.get("message", {}).get("content") == prompt)
    assert entry["message"].get("_start_reason") == ("background-completion" if start_reason == "background-completion" else None)
    start = next(record for record in result["records"] if record["kind"] == "run_start")
    assert start["run_spec"]["start_reason"] == start_reason
    snapshots = [event["payload"]["turn"] for record in result["records"] for event in record.get("events", []) if event["type"] == "turn:snapshot"]
    assert any(turn["role"] == "user" for turn in snapshots)
    assert '"notification_type": "bg:wakeup"' not in json.dumps(snapshots)


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_headless_terminal_err_msg_marks_failed():
    await _go_test('^TestS1HeadlessTerminalErrorAndWhitespace$')


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_headless_fallback_result_on_missing_submit():
    await _go_test('^TestS1HeadlessMissingSubmitKeepsTextResult$')


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_headless_exception_end_includes_result():
    await _go_test('^TestHeadlessFailuresPersistStructuredResult$/runner_error')


@pytest.mark.asyncio
@pytest.mark.process
async def test_runner_diagnostics_keep_run_identity():
    await _go_test('^TestDiagnosticJSONLRecordsOnlyBoundedRunMetadata$', './internal/runner/observability')


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_passes_background_completion_callback_into_tool_context():
    await _go_test('^TestBackgroundCompletionWakesEndedRun$')


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_passes_plan_progress_tracker_in_executing_mode():
    await _go_test('^TestPlanProgressIsLoggedDuringRunAfterWorkspaceChange$')


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_emits_pause_tool_name_on_chat_end():
    await _go_test('^TestInteractivePauseAndHeadlessTerminalPersistOutcomes$/question')


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_emits_chat_run_id_on_failed_chat_end():
    await _go_test('^TestS1ContinuationFailureCreatesOwnFailedAssistant$')


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_persists_error_for_partial_failed_turn():
    await _go_test('^TestS1ProviderFailurePersistsStreamedAssistant$')


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_empty_output_persists_failed_turn_before_system_error():
    await _go_test('^TestS1EmptyOutputPersistsFailedAssistant$')


@pytest.mark.asyncio
@pytest.mark.process
async def test_chat_orchestrator_continuation_failure_does_not_annotate_earlier_failed_turn():
    await _go_test('^TestS1ContinuationFailureCreatesOwnFailedAssistant$')


@pytest.mark.asyncio
@pytest.mark.process
async def test_stop_during_final_snapshot_emits_interrupted_end_after_snapshot():
    await _go_test('^TestS1StopDuringFinalSnapshotWaitsAndEndsInterrupted$')
