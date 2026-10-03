"""S1 ordinary observers do not acquire ownership of an independently running task."""
import asyncio
import json
import os
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.runner_port import RunResult, RunState, RunTicket
from blade_agent.server import runner_dispatch as dispatch


def _jsonl(*records):
    return b"".join(json.dumps(record, ensure_ascii=False).encode() + b"\n" for record in records)


@pytest.mark.asyncio
async def test_observer_follows_atomic_replacement_and_partial_utf8(tmp_path, monkeypatch):
    path = tmp_path / "session.jsonl"
    start = {"kind": "run_start", "run_id": "r", "log_seq": 1}
    old = _jsonl(start, {"kind": "message", "message": {"content": "old" * 1000}})
    path.write_bytes(old)
    # TruncateWithCommand retains controls, rewrites the selected branch, and
    # appends its receipt in a new file. Its size need not shrink.
    replacement = _jsonl(start, {"kind": "truncate", "log_seq": 3},
                         {"kind": "run_end", "run_id": "other", "status": "failed"})
    terminal = _jsonl({"kind": "run_end", "run_id": "r", "status": "interrupted",
                       "finish_reason": "stopped", "output": "回溯🙂"})
    cut = terminal.index("🙂".encode()) + 2
    polls = 0

    async def advance(_delay):
        nonlocal polls
        polls += 1
        if polls == 1:
            temporary = tmp_path / ".session.jsonl.truncate.tmp"
            temporary.write_bytes(replacement)
            os.replace(temporary, path)
        elif polls == 2:
            with path.open("ab") as stream:
                stream.write(terminal[:cut])
        elif polls == 3:
            with path.open("ab") as stream:
                stream.write(terminal[cut:])
        else:
            pytest.fail("observer skipped the replacement's matching terminal")

    monkeypatch.setattr(dispatch.asyncio, "sleep", advance)
    result = await dispatch.observe_run_end(RunTicket("s", "r"), path)
    assert result.status == "interrupted"
    assert result.output == "回溯🙂"
    assert polls == 3


@pytest.mark.parametrize("extra", [0, 100], ids=["same-size", "longer"])
@pytest.mark.parametrize("kind", ["run_end", "run_rejected"])
def test_tail_finds_terminal_before_old_offset_in_replacement(tmp_path, extra, kind):
    path = tmp_path / "session.jsonl"
    old = _jsonl({"kind": "message", "message": {"content": "old" * 100}})
    path.write_bytes(old)
    tail = dispatch._LogTail(path, "r")
    assert tail.terminal() is None
    terminal = _jsonl({"kind": kind, "run_id": "r", "status": "interrupted", "finish_reason": "stopped"})
    temporary = tmp_path / ".session.jsonl.truncate.tmp"
    temporary.write_bytes(terminal + b" " * (len(old) - len(terminal) - 1 + extra) + b"\n")
    os.replace(temporary, path)
    if kind == "run_rejected":
        with pytest.raises(dispatch.RunRejectedError):
            tail.terminal()
    else:
        result = tail.terminal()
        assert result is not None and result.status == "interrupted"


def test_tail_uses_open_file_identity_during_path_replacement(tmp_path, monkeypatch):
    path = tmp_path / "session.jsonl"
    old = _jsonl({"kind": "message", "message": {"content": "old" * 100}})
    path.write_bytes(old)
    tail = dispatch._LogTail(path, "r")
    assert tail.terminal() is None
    terminal = _jsonl({"kind": "run_end", "run_id": "r", "status": "interrupted", "finish_reason": "stopped"})
    temporary = tmp_path / ".session.jsonl.truncate.tmp"
    temporary.write_bytes(terminal + b" " * (len(old) - len(terminal) - 1) + b"\n")
    original_open = Path.open
    replaced = False

    def open_then_replace(self, *args, **kwargs):
        nonlocal replaced
        stream = original_open(self, *args, **kwargs)
        if self == path and not replaced:
            replaced = True
            os.replace(temporary, path)
        return stream

    monkeypatch.setattr(Path, "open", open_then_replace)
    # This poll still owns the old inode. Pairing its offset with path.stat()
    # would remember the new inode and skip its same-length terminal forever.
    assert tail.terminal() is None
    result = tail.terminal()
    assert result is not None and result.status == "interrupted"


@pytest.mark.parametrize("rewrite", ["replace", "shrink"])
def test_tail_rebuilds_observation_state_after_rewrite(tmp_path, rewrite):
    path = tmp_path / "session.jsonl"
    start = {"kind": "run_start", "run_id": "r", "log_seq": 5,
             "run_spec": {"tool_names": {"submit": "headless:submit_result"}}}
    path.write_bytes(_jsonl(
        start,
        {"kind": "message", "message": {"role": "assistant", "tool_calls": [
            {"id": "call", "function": {"name": "submit", "arguments": '{"result_path":"old.yaml"}'}}]}},
        {"kind": "message", "message": {"role": "tool", "tool_call_id": "call", "content": '{"status":"submitted"}'}},
        {"kind": "compaction", "id": "removed-compaction"},
    ))
    tail = dispatch._LogTail(path, "r", compaction=True)
    assert tail.terminal() is None
    assert tail.submitted_arguments == {"result_path": "old.yaml"}
    assert tail.compaction_record is not None
    # Rewind retains run controls while removing branch messages. Replaying
    # the retained start must not resurrect a removed submission/compaction.
    replacement = _jsonl(start, {"kind": "truncate", "log_seq": 6})
    before = path.stat()
    if rewrite == "replace":
        temporary = tmp_path / ".session.jsonl.truncate.tmp"
        temporary.write_bytes(replacement)
        os.replace(temporary, path)
    else:
        path.write_bytes(replacement)
        after = path.stat()
        assert (before.st_dev, before.st_ino) == (after.st_dev, after.st_ino)
    assert tail.terminal() is None
    assert tail.started == RunState("", "r", "running", 5)
    assert tail.active
    assert tail.calls == {} and tail.tool_names == {"submit": "headless:submit_result"}
    assert tail.submitted_arguments is None and tail.compaction_record is None


@pytest.mark.asyncio
async def test_observer_cancellation_does_not_send_stop(tmp_path: Path, monkeypatch):
    stop = AsyncMock()
    monkeypatch.setattr(dispatch, "stop_run", stop)
    entered = asyncio.Event()
    async def sleeping(_delay):
        entered.set()
        await asyncio.Future()
    monkeypatch.setattr(dispatch.asyncio, "sleep", sleeping)
    task = asyncio.create_task(dispatch.observe_run_end(RunTicket("s", "r"), tmp_path / "log"))
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    stop.assert_not_called()


@pytest.mark.asyncio
async def test_observer_timeout_does_not_send_stop(tmp_path: Path, monkeypatch):
    stop = AsyncMock()
    monkeypatch.setattr(dispatch, "stop_run", stop)
    with pytest.raises(dispatch.RunTimeout):
        await dispatch.observe_run_end(RunTicket("s", "r"), tmp_path / "log", timeout=0)
    stop.assert_not_called()


@pytest.mark.asyncio
async def test_start_confirmation_is_from_matching_durable_run(tmp_path: Path):
    path = tmp_path / "log"
    path.write_text("\n".join(json.dumps(record) for record in [
        {"kind": "run_start", "run_id": "other", "log_seq": 1},
        {"kind": "run_end", "run_id": "other", "status": "completed", "finish_reason": "completed"},
        {"kind": "run_start", "run_id": "r", "log_seq": 3},
    ]) + "\n")
    state = await dispatch.observe_run_start(RunTicket("s", "r"), path)
    assert state == RunState("s", "r", "running", 3)


@pytest.mark.asyncio
async def test_start_failure_is_not_reported_as_started(tmp_path: Path):
    path = tmp_path / "log"
    path.write_text(json.dumps({"kind": "run_end", "run_id": "r", "status": "failed", "finish_reason": "error", "error": "cannot start"})+"\n")
    result = await dispatch.observe_run_start(RunTicket("s", "r"), path)
    assert isinstance(result, RunResult)
    assert result.status == "failed"
    assert result.duration_ms is None


@pytest.mark.asyncio
async def test_manual_compaction_observer_reads_its_compaction_terminal(tmp_path: Path):
    path = tmp_path / "log"
    path.write_text("\n".join(json.dumps(record) for record in [
        {"kind": "run_start", "run_id": "manual", "run_spec": {"start_reason": "manual-compaction"}},
        {"kind": "compaction", "id": "compact-tip", "message": {"role": "user", "content": "summary"},
         "data": {"compaction_id": "compact-id", "tokens_before": 1000, "tokens_after": 100}},
        {"kind": "run_end", "run_id": "manual", "status": "completed", "finish_reason": "completed", "compaction_run": True},
    ]) + "\n")
    result = await asyncio.wait_for(dispatch.observe_compaction_end(RunTicket("s", "manual"), path), 1)
    assert result["compaction_id"] == "compact-id"
    assert result["new_branch_tip"] == "compact-tip"
    assert result["summary_text"] == "summary"
    assert result["tokens_before"] == 1000
    # A maintenance terminal must not masquerade as an ordinary chat result.
    assert dispatch._LogTail(path, "manual").terminal() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("observer", [dispatch.observe_run_start, dispatch.observe_run_end, dispatch.observe_compaction_end])
@pytest.mark.parametrize(("reason", "status"), [("busy", 409), ("invalid_request", 500), ("unknown", 500)])
async def test_rejected_admission_preserves_reason_without_a_fake_run_terminal(tmp_path, observer, reason, status):
    from blade_agent.host.runner_port import RunRejectedError
    path = tmp_path / "log"
    path.write_text(json.dumps({"kind": "run_rejected", "run_id": "r", "reason": reason, "log_seq": 1}) + "\n")
    with pytest.raises(RunRejectedError) as caught:
        await observer(RunTicket("s", "r"), path)
    assert caught.value.status_code == status
    assert caught.value.reason == reason
    assert caught.value.ticket == RunTicket("s", "r")
    assert "run_end" not in path.read_text()
