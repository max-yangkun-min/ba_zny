"""A paused Go child remains visible and resumable through durable history.

The retired Python ChildPauseState registry is replaced by loop_started's
frozen loop_spec and child_pause records. Exercise those records through the
real Go runner and authenticated Python Context service, then rebuild the UI.
"""
from __future__ import annotations

import pytest

from blade_agent.host.runner_port import RunResult
from blade_agent.host.sessions import SessionManager
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine,
    run_go_context_turn,
)


@pytest.mark.process
@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_fork_pause_bubbles_child_askuser_and_registers_pause_state(
    monkeypatch, tmp_path, go_replay_baseline_binary,
) -> None:
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("s1", "intent", user_id="alice")
    engine = make_context_engine(tmp_path, manager)
    result = await run_go_context_turn(
        engine, go_replay_baseline_binary, "s1", "请确认订单编号", "unused",
        monkeypatch, child=True, pause_child=True,
    )
    records = result["records"]
    outcome = next(record for record in reversed(records) if record["kind"] == "run_end")
    assert outcome["status"] == "waiting_for_input"
    visible = RunResult.from_record(outcome)
    assert visible.status == "paused" and visible.finish_reason == "ask_user"
    pause = visible.pause_tool
    assert pause is not None
    assert pause["tool_call_id"] == "ask-fixture"
    assert pause["name"] == "builtin:AskUserQuestion"
    assert pause["source_loop"]["description"] == "child fixture"
    child_loop = pause["source_loop"]["name"]
    assert child_loop.startswith("agent:")

    # Selection is owned by the same Go reducer used for answer validation;
    # Python must not maintain a second branch/control scanning algorithm.
    assert len(result["pending_questions"]) == 1
    pending = result["pending_questions"][0]
    assert pending["LoopName"] == child_loop
    assert pending["ToolCallID"] == "ask-fixture"
    assert pending["Answered"] is False and pending["Legacy"] is False
    assert pending["Pause"]["parent_fork_tool_call_id"] == "fork-fixture"
    assert pending["Pause"]["source_loop"]["description"] == "child fixture"
    child_prompt = next(message["content"] for message in result["child_messages"]
                        if message.get("role") == "user" and "# 你的任务" in str(message.get("content")))
    assert "请确认订单编号" in child_prompt
    started = next(record for record in records if record["kind"] == "loop_started")
    frozen = started["loop_spec"]
    assert frozen["session_id"] == "s1" and frozen["user_id"] == "alice"
    assert frozen["parent_tool_call_id"] == "fork-fixture"
    direct_task = "# 你的任务\n\n" + frozen["prompt"]
    expected_prompt = frozen["parent_summary"] + "\n\n---\n\n" + direct_task if frozen["parent_summary"] else direct_task
    assert child_prompt.endswith(expected_prompt)
    assert frozen["max_turns"] > 0

    history = manager.history_store("s1")
    child_entries = [entry for entry in history.all_entries() if entry.get("loop_name") == child_loop]
    child_messages = [entry["message"] for entry in child_entries if entry.get("kind") == "message"]
    # The initial task is frozen in loop_spec (verified above); the answer is a
    # durable message. Both survive worker replacement without a local registry.
    assert len(child_messages) == 1 and child_messages[0]["role"] == "assistant"
    assert child_messages[0]["tool_calls"][0]["id"] == "ask-fixture"
    timing = next(entry for entry in child_entries if entry.get("kind") == "run_timing")
    assert timing["data"]["scope"] == "subagent"
    assert timing["data"]["duration_ms"] >= 0
    assert any(entry.get("loop_name") == child_loop and entry.get("kind") == "message"
               for entry in history.entries(branch_tip=history.active_branch))
    pause_control = next(entry for entry in records if entry.get("kind") == "child_pause")
    assert "id" not in pause_control and "parent_id" not in pause_control
    assert pause_control["loop_name"] == "root"
    assert pause_control["data"]["child_pause_tool_call_id"] == "ask-fixture"
    assert pause_control["data"]["parent_fork_tool_call_id"] == "fork-fixture"
    turns = [event["payload"]["turn"] for record in records for event in record["events"]
             if event["type"] == "turn:snapshot"]
    assert any(turn["loop_id"] == child_loop and any(
        engine.display_name_for_tool(call["tool_name"]) == "向用户提问" for call in turn["tool_calls"]
    ) for turn in turns)
