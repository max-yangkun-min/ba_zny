"""Fork business invariants through the owning Go loop and retained Python ports.

S1 restores children from durable loop specifications. The old in-memory
ChildPauseState registry and arbitrary injected registry-refresh callback are
retired; catalog/child-tool snapshots are deliberately frozen across answers.
"""
from __future__ import annotations

import json
from types import SimpleNamespace
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import httpx
import pytest

from blade_agent.host.runner_port import RunnerRequest, RunTicket
from blade_agent.host.sessions import SessionManager
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import _RecordingEventHandler, make_context_engine, run_go_context_test


def _engine(tmp_path):
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("s1", "intent", user_id="user-1")
    return make_context_engine(tmp_path, manager)


@asynccontextmanager
async def _authoritative_adapter(monkeypatch):
    from blade_agent.server import runner_adapter, service_auth
    from blade_agent.server.runner_adapter import RunnerAdapter
    from blade_agent.server.runner_client import RunnerInternalClient

    calls = []
    state = {"pending": "ask-child-1"}

    def respond(request):
        assert request.url.host == "127.0.0.1"
        operation = request.url.path.rsplit("/", 1)[-1]
        body = json.loads(request.content)
        calls.append((operation, body))
        if operation == "state":
            question = None if not body.get("include_pending") or body.get("branch_tip") == "before-child" else {
                "tool_call_id": state["pending"], "name": "builtin:AskUserQuestion",
                "source_loop": {"name": "agent:child", "description": "child"},
            }
            return httpx.Response(200, json={
                "status": "waiting_for_input", "busy": False,
                "pending_child_question": question,
                "admission_log_seq": 31 if state["pending"] == "next-child-question" else 19,
            })
        assert operation == "answer"
        state["pending"] = "next-child-question"
        return httpx.Response(200, json={"run_id": "answered", "branch_tip": "answer-entry", "admission_log_seq": 30})

    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: b"offline-fixture-key" * 2)
    delivered = AsyncMock(side_effect=lambda *args, **kwargs: RunTicket(kwargs["session_id"], kwargs["run_id"] or "ordinary"))
    monkeypatch.setattr(runner_adapter, "submit_run", delivered)
    client = RunnerInternalClient("http://127.0.0.1:9")
    await client.close()
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(respond), trust_env=False)
    adapter = RunnerAdapter(object(), object(), client, object())
    try:
        yield SimpleNamespace(port=adapter, calls=calls, delivered=delivered)
    finally:
        await client.close()


@pytest.mark.process
@pytest.mark.asyncio
async def test_root_ask_answer_event_contains_persisted_id_and_normalized_data():
    await run_go_context_test("^TestS1RootAnswerKeepsPersistedIdentityAndStructuredData$", package="./internal/server")


@pytest.mark.process
@pytest.mark.asyncio
async def test_root_tool_round_keeps_profile_frozen_within_run():
    await run_go_context_test("^TestS1RootToolRoundKeepsContextFrozen$")


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_pause_resume_completes_child_then_parent():
    await run_go_context_test("^Test(ChildPauseRestoresFromHistory|ParentHistorySnapshotExcludesContextAndPairsCalls)$")


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_pause_resume_supports_multiple_child_questions():
    await run_go_context_test("^Test(S1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers|ParallelChildrenPauseAndAnswerInOrder)$")


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_resume_paused_emits_loop_child_pause_event():
    # Durable child_pause IDs change on a second question in the same child;
    # projections consume those same records instead of a Python live callback.
    await run_go_context_test("^TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers$")


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_resume_repause_keeps_frozen_dynamic_tool_snapshot():
    # The old fake installed an arbitrary provider in a resume callback. S1's
    # persisted catalog is intentionally not refreshed in an ongoing child.
    # Verify actual re-pause keeps its original schema even after server change.
    await run_go_context_test("^TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers$")


@pytest.mark.asyncio
async def test_fork_pause_resume_converts_plain_text_message_to_answer_payload(monkeypatch):
    async with _authoritative_adapter(monkeypatch) as wire:
        ticket = await wire.port.submit(RunnerRequest("s1", "user-1", {"message": "A-001", "branch_tip": "old-question-tip"}))
        assert ticket == RunTicket("s1", "answered")
        assert [operation for operation, _ in wire.calls] == ["state", "answer", "state"]
        assert wire.calls[0][1] == {"session_id": "s1", "branch_tip": "old-question-tip", "include_pending": True}
        assert wire.calls[2][1] == {"session_id": "s1", "branch_tip": "answer-entry", "include_pending": True}
        answer = wire.calls[1][1]
        assert answer["session_id"] == "s1" and answer["user_id"] == "user-1"
        assert answer["answer"] == {
            "tool_call_id": "ask-child-1", "custom": {"0": "A-001"}, "answer": "A-001",
        }
        wire.delivered.assert_awaited_once()
        delivery = wire.delivered.call_args.kwargs
        assert delivery["run_id"] == "answered"
        assert delivery["input"].start_reason == "ask-user-resume"
        assert delivery["input"].branch_tip == "answer-entry"
        assert delivery["expected_admission_log_seq"] == 30
        # A second pending child from the post-answer state must not receive
        # the same text implicitly; the single explicit answer owns this run.
        assert len([call for call in wire.calls if call[0] == "answer"]) == 1


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_pause_resume_keeps_answer_and_child_result_on_visible_history_branch():
    await run_go_context_test("^TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers$")


@pytest.mark.asyncio
async def test_fork_pause_resume_rejects_empty_chat_while_child_pause_is_pending(monkeypatch):
    async with _authoritative_adapter(monkeypatch) as wire:
        for message in (None, "", "  "):
            with pytest.raises(ValueError, match="回答"):
                await wire.port.submit(RunnerRequest("s1", "user-1", {"message": message}))
        assert [operation for operation, _ in wire.calls] == ["state"] * 3
        assert all(payload == {"session_id": "s1", "include_pending": True} for _, payload in wire.calls)
        wire.delivered.assert_not_called()


@pytest.mark.asyncio
async def test_history_pending_fork_pause_respects_branch_tip(monkeypatch):
    # The adapter forwards branch selection to Go's PendingQuestions reducer;
    # actual branch membership and answered filtering are tested in Go state.
    async with _authoritative_adapter(monkeypatch) as wire:
        before = await wire.port.state("s1", branch_tip="before-child", include_pending=True)
        selected = await wire.port.state("s1", branch_tip="child-question", include_pending=True)
        assert before.pending_child_question is None
        assert selected.pending_child_question["tool_call_id"] == "ask-child-1"
        ticket = await wire.port.submit(RunnerRequest("s1", "user-1", {
            "message": "new branch message", "branch_tip": "before-child",
        }))
        assert ticket == RunTicket("s1", "ordinary")
        assert wire.calls == [
            ("state", {"session_id": "s1", "branch_tip": "before-child", "include_pending": True}),
            ("state", {"session_id": "s1", "branch_tip": "child-question", "include_pending": True}),
            ("state", {"session_id": "s1", "branch_tip": "before-child", "include_pending": True}),
        ]
        assert wire.delivered.call_args.kwargs["input"].branch_tip == "before-child"


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_pause_resume_expires_abandoned_answer_after_rewind():
    # There is no registry to clear; Go fences answers against the selected
    # branch and generates a fresh run ID after rewind.
    await run_go_context_test("^Test(RunnerAnswerAfterRewindGetsNewRunID|RecoverRunnerAnswerIgnoresRewoundAnswer)$", package="./internal/server")


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_pause_resume_ignores_foreign_session_tool_call_id():
    await run_go_context_test("^TestS1AnswerRejectsForeignStaleAndMismatchedQuestionWithoutWrite$/foreign$", package="./internal/server")


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_pause_resume_rejects_stale_tool_call_id_while_child_pause_is_pending():
    await run_go_context_test("^TestS1AnswerRejectsForeignStaleAndMismatchedQuestionWithoutWrite$/stale$", package="./internal/server")


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_pause_resume_restores_without_registry_and_rejects_legacy_question():
    # New-format questions restore without process state; only pre-switch child
    # questions without a frozen spec are explicitly expired, never fabricated.
    await run_go_context_test("^TestChildPauseRestoresFromHistory$")
    await run_go_context_test("^TestRunnerAnswerKeepsOldChildQuestionExpired$", package="./internal/server")


@pytest.mark.process
@pytest.mark.asyncio
async def test_fork_pause_resume_preserves_child_runtime_tool_snapshot():
    await run_go_context_test("^TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers$")


@pytest.mark.process
@pytest.mark.asyncio
async def test_child_tool_snapshot_restores_serialized_dynamic_schemas():
    # Serialized tool schemas/names replace references to Python provider
    # instances. The runtime snapshot remains stable over both re-pauses.
    await run_go_context_test("^TestS1ChildRepeatedQuestionsKeepFrozenToolsAndVisibleAnswers$")


def test_record_fork_entry_normalizes_tool_ui_side_channel(tmp_path):
    engine = _engine(tmp_path)
    handler = _RecordingEventHandler()
    engine._record_fork_entry("s1", "agent:child", {
        "role": "tool", "tool_call_id": "call-1", "content": json.dumps({
            "message": "ok", "_meta": {"ui": {"resourceHTML": "x", "target": "inline", "height": 360}},
        }),
    }, handler)
    entries = engine.session_manager.history_store("s1").all_entries()
    message = next(entry for entry in entries if entry.get("kind") == "message" and entry.get("message", {}).get("role") == "tool")
    ui = next(entry for entry in entries if entry.get("kind") == "tool_ui")
    assert message["loop_name"] == "agent:child"
    assert json.loads(message["message"]["content"]) == {"message": "ok"}
    assert ui["loop_name"] == "agent:child" and ui["parent_id"] == message["id"]
    assert ui["data"]["ui"] == {"resourceHTML": "x", "target": "inline", "height": 360}
    assert any(event.type == "loop:tool_ui" for event in handler.events)
