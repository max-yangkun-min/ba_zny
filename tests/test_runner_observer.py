"""S1 ordinary observers do not acquire ownership of an independently running task."""
import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.runner_port import RunResult, RunState, RunTicket
from blade_agent.server import runner_dispatch as dispatch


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
@pytest.mark.parametrize("observer", [dispatch.observe_run_start, dispatch.observe_run_end])
async def test_rejected_admission_is_409_without_a_fake_run_terminal(tmp_path, observer):
    from blade_agent.host.runner_port import RunRejectedError
    path = tmp_path / "log"
    path.write_text(json.dumps({"kind": "run_rejected", "run_id": "r", "reason": "busy", "log_seq": 1}) + "\n")
    with pytest.raises(RunRejectedError) as caught:
        await observer(RunTicket("s", "r"), path)
    assert caught.value.status_code == 409
    assert caught.value.ticket == RunTicket("s", "r")
    assert "run_end" not in path.read_text()
