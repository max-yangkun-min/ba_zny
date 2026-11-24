"""Unwired delivery/settlement against Python caller semantics."""
import asyncio
import json
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from blade_agent.host.sessions import SessionManager, SessionStatus
from blade_agent.server import service_auth
from blade_agent.server.runner_dispatch import (
    ChatInput, RunResult, RunTicket, _LogTail, operations_result_path, submit_run, wait_run_end,
)
from blade_agent.server.runtime_env_crypto import decrypt_runtime_env


@pytest.mark.asyncio
async def test_submit_encrypts_snapshot_and_checks_ownership(tmp_path):
    service_auth.configure(tmp_path)
    manager = SessionManager(tmp_path / "workspace")
    manager.index.create("s1", "test", user_id="alice")
    manager.index.update_status("s1", SessionStatus.COMPLETED)
    before = manager.index.get("s1").updated_at

    async def deliver(*_args):
        session = await asyncio.to_thread(manager.index.get, "s1")
        assert session.updated_at > before
        assert session.status is SessionStatus.COMPLETED
        return "1-0"

    transport = SimpleNamespace(eval=AsyncMock(side_effect=deliver))
    engine = SimpleNamespace(get_session=manager.index.get, session_manager=manager)
    fields = dict(message=[{"type": "text", "text": "hello"}], display_message="visible",
                  client_request_id="request", thinking_override=False, branch_tip="branch",
                  headless=True, output_schema={"type": "object"}, compaction_ratio=0.5,
                  start_reason="background", app_runtime_note="app", room_note="room")
    input = ChatInput(**fields)
    tickets = []
    for env in ({"KEY": "secret", "应用": "中文"}, {}, None):
        ticket = await submit_run(engine, transport, session_id="s1", user_id="alice", input=input, runtime_env=env)
        tickets.append(ticket)
        payload = json.loads(transport.eval.call_args.args[-1])
        assert payload["input"] == fields
        assert payload["run_id"] == ticket.run_id
        assert decrypt_runtime_env(service_auth._load_or_create_key(), "s1", ticket.run_id, payload["runtime_env"]) == (env or {})
        assert "secret" not in json.dumps(payload)
    assert len({ticket.run_id for ticket in tickets}) == 3
    transport.eval.reset_mock()
    with pytest.raises(HTTPException):
        await submit_run(engine, transport, session_id="s1", user_id="other", input=input)
    transport.eval.assert_not_called()


@pytest.mark.parametrize("status,reason,structured,pause,output", [
    ("completed", "terminal_tool", {"err_msg": ""}, None, "done"),
    ("failed", "terminal_tool", {"err_msg": "failed validation"}, None, ""),
    ("failed", "max_turns", None, None, "preview"),
    ("waiting_for_input", "ask_user", None, {"name": "builtin:AskUserQuestion"}, ""),
])
def test_caller_result_matches_python(status, reason, structured, pause, output):
    result = RunResult.from_record(dict(status=status, finish_reason=reason, structured_result=structured,
                                       pause_tool_data=pause, output=output))
    python_result = SimpleNamespace(status="paused" if status == "waiting_for_input" else status,
                                    finish_reason=reason, structured_result=structured, pause_tool=pause, output=output)
    expected_board_ok = (python_result.status == "completed" and reason == "terminal_tool"
                         and not str((structured or {}).get("err_msg") or "").strip())
    assert (result.board_error() is None) == expected_board_ok


@pytest.mark.asyncio
async def test_wait_matches_run_and_retries_partial_line(tmp_path):
    path = tmp_path / "session.jsonl"
    path.write_text(json.dumps(dict(kind="run_end", run_id="other", status="completed", finish_reason="stop")) + "\n")
    tail = _LogTail(path, "r1")
    assert tail.terminal() is None
    with path.open("a") as handle:
        handle.write('{"kind":"run_end","run_id":"r1",')
    assert tail.terminal() is None
    with path.open("a") as handle:
        handle.write('"status":"failed","finish_reason":"max_turns"}\n')
    transport = SimpleNamespace(eval=AsyncMock())
    result = await wait_run_end(transport, RunTicket("s1", "r1"), path, timeout=1)
    assert result.status == "failed"
    transport.eval.assert_not_called()
    with pytest.raises(TimeoutError):
        await wait_run_end(transport, RunTicket("s1", "new"), path, timeout=0)
    transport.eval.assert_not_called()
    task = asyncio.create_task(wait_run_end(transport, RunTicket("s1", "cancelled"), path))
    await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    transport.eval.assert_not_called()


@pytest.mark.asyncio
async def test_operations_submitted_and_current_file_rules(tmp_path):
    descriptor = {"type": "operations_analytics", "params": {"output_dir": str(tmp_path), "container_dir": "/sandbox"}}
    submitted = tmp_path / "custom.yaml"
    submitted.write_text("ok")
    arguments = {"result_path": "/sandbox/custom.yaml", "err_msg": ""}
    result = RunResult(status="completed", finish_reason="terminal_tool", structured_result=arguments)
    assert await operations_result_path(result, descriptor, 0) == submitted
    assert await operations_result_path(None, descriptor, 0, arguments) == submitted
    with pytest.raises(RuntimeError):
        await operations_result_path(None, descriptor, 0)
    fallback = tmp_path / "分析结果.yaml"
    fallback.write_text("ok")
    os.utime(fallback, (100, 100))
    assert await operations_result_path(None, descriptor, 99) == fallback
    with pytest.raises(RuntimeError):
        await operations_result_path(None, descriptor, 100)
    fallback.unlink()
    fallback.symlink_to(submitted)
    with pytest.raises(RuntimeError):
        await operations_result_path(None, descriptor, 0)


def test_successful_submission_survives_timeout_but_not_failed_or_other_run(tmp_path):
    path = tmp_path / "session.jsonl"
    rows = [dict(kind="run_start", run_id="r1", run_spec={"tool_names": {"submit": "headless:submit_result"}}),
            dict(kind="message", loop_name="root", message={"role": "assistant", "tool_calls": [
                {"id": "call", "function": {"name": "submit", "arguments": '{"result_path":"custom.yaml"}'}}]}),
            dict(kind="message", message={"role": "tool", "tool_call_id": "call", "_error": True,
                                          "content": '{"status":"submitted"}'})]
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    tail = _LogTail(path, "r1")
    assert tail.terminal() is None and tail.submitted_arguments is None
    with path.open("a") as handle:
        handle.write(json.dumps(dict(kind="message", message={"role": "tool", "tool_call_id": "call",
                                                               "content": '{"status":"submitted"}'})) + "\n")
    assert tail.terminal() is None and tail.submitted_arguments == {"result_path": "custom.yaml"}
    other = _LogTail(path, "r2")
    assert other.terminal() is None and other.submitted_arguments is None


@pytest.mark.asyncio
async def test_timeout_keeps_validated_custom_submission(tmp_path):
    from blade_agent.server.runner_dispatch import RunTimeout
    path = tmp_path / "session.jsonl"
    rows = [dict(kind="run_start", run_id="r1", run_spec={"tool_names": {"submit": "headless:submit_result"}}),
            dict(kind="message", message={"role": "assistant", "tool_calls": [
                {"id": "call", "function": {"name": "submit", "arguments": '{"result_path":"custom.yaml"}'}}]}),
            dict(kind="message", message={"role": "tool", "tool_call_id": "call", "content": '{"status":"submitted"}'})]
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    transport = SimpleNamespace(eval=AsyncMock())
    with pytest.raises(RunTimeout) as timeout:
        await wait_run_end(transport, RunTicket("s1", "r1"), path, timeout=0.1)
    assert timeout.value.submitted_arguments == {"result_path": "custom.yaml"}
    (tmp_path / "custom.yaml").write_text("ok")
    descriptor = {"type": "operations_analytics", "params": {"output_dir": str(tmp_path), "container_dir": "/sandbox"}}
    assert await operations_result_path(None, descriptor, 0, timeout.value.submitted_arguments) == tmp_path / "custom.yaml"


@pytest.mark.asyncio
async def test_log_wait_does_not_block_event_loop(monkeypatch, tmp_path):
    import threading
    entered, release = threading.Event(), threading.Event()
    loop_thread = threading.get_ident()
    threads = []

    def read(_self):
        threads.append(threading.get_ident())
        entered.set()
        assert release.wait(1)
        return RunResult(status="completed", finish_reason="terminal_tool", structured_result={})

    monkeypatch.setattr(_LogTail, "terminal", read)
    task = asyncio.create_task(wait_run_end(SimpleNamespace(eval=AsyncMock()), RunTicket("s1", "r1"), tmp_path / "log"))
    try:
        assert await asyncio.to_thread(entered.wait, 1)
        assert not task.done()
    finally:
        release.set()
    assert (await task).status == "completed"
    assert threads == [threads[0]] and threads[0] != loop_thread


@pytest.mark.asyncio
async def test_stop_delivery_deadline_is_bounded_and_ticket_scoped(monkeypatch):
    from blade_agent.server import runner_dispatch as dispatch
    monkeypatch.setattr(dispatch, "STOP_DELIVERY_TIMEOUT", 0.01)
    started, cancelled = asyncio.Event(), asyncio.Event()
    async def blocked(*args):
        command = json.loads(args[-1])
        assert args[-2] == "sess:{s}:cmd"
        assert command["kind"] == "StopRun"
        assert command["payload"] == {"run_id": "fixed"}
        started.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(dispatch.stop_run(SimpleNamespace(eval=blocked), RunTicket("s", "fixed")), 1)
    assert started.is_set() and cancelled.is_set()


@pytest.mark.asyncio
async def test_stop_queue_rejection_is_not_success():
    from blade_agent.host.runner_port import RunDeliveryRejected
    from blade_agent.server.runner_dispatch import stop_run
    ticket = RunTicket("s", "fixed")
    with pytest.raises(RunDeliveryRejected) as caught:
        await stop_run(SimpleNamespace(eval=AsyncMock(return_value=None)), ticket)
    assert caught.value.ticket == ticket
