"""Public submission uses authoritative state, never a Python task registry."""
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.runner_port import RunnerRequest, RunBusyError, RunTicket
from blade_agent.server.runner_adapter import RunnerAdapter
from blade_agent.server import runner_adapter


@pytest.mark.asyncio
@pytest.mark.parametrize("state", [
    {"run_id": "running", "status": "running", "busy": True},
    {"status": "created", "busy": True},
    {"run_id": "old", "status": "waiting_for_input", "busy": True},
    {"run_id": "old", "status": "completed", "maintenance_run_id": "manual"},
])
@pytest.mark.parametrize("owner", [None, "board:1"])
async def test_known_busy_rejects_before_owner_registration_and_delivery(monkeypatch, state, owner):
    direct, waited = AsyncMock(), AsyncMock()
    monkeypatch.setattr(runner_adapter, "submit_run", direct)
    monkeypatch.setattr("blade_agent.server.runner_lifecycle.submit_waited_run", waited)
    client = SimpleNamespace(request=AsyncMock(return_value=state))
    adapter = RunnerAdapter(object(), object(), client, object())
    with pytest.raises(RunBusyError) as caught:
        await adapter.submit(RunnerRequest("s", "u", {"message": "work"}), owner=owner)
    assert caught.value.status_code == 409
    assert caught.value.ticket == RunTicket("s", "")
    assert str(caught.value) == "会话正在执行其他操作，请稍后重试"
    direct.assert_not_called()
    waited.assert_not_called()
    client.request.assert_awaited_once_with("state", {"session_id": "s", "include_pending": True})


@pytest.mark.asyncio
@pytest.mark.parametrize("owner", [None, "board:1"])
@pytest.mark.parametrize("status,busy", [("completed", False), ("completed", True), ("failed", True), ("interrupted", True)])
async def test_available_submission_carries_exact_admission_version(monkeypatch, owner, status, busy):
    direct, waited = AsyncMock(), AsyncMock()
    monkeypatch.setattr(runner_adapter, "submit_run", direct)
    monkeypatch.setattr("blade_agent.server.runner_lifecycle.submit_waited_run", waited)
    client = SimpleNamespace(request=AsyncMock(return_value={"status": status, "busy": busy, "admission_log_seq": 42}))
    adapter = RunnerAdapter(object(), object(), client, object())
    await adapter.submit(RunnerRequest("s", "u", {"message": "work"}), owner=owner)
    assert (waited if owner else direct).call_args.kwargs["expected_admission_log_seq"] == 42


@pytest.mark.asyncio
async def test_ordinary_run_after_replay_stops_actual_run_ticket(monkeypatch):
    from blade_agent.host.runner_port import RunTicket
    stop = AsyncMock()
    monkeypatch.setattr(runner_adapter, "stop_run", stop)
    client = SimpleNamespace(request=AsyncMock(return_value={
        "run_id": "ordinary-after-replay", "status": "running", "source": "runner", "busy": True,
    }))
    transport = object()
    adapter = RunnerAdapter(object(), transport, client, object())
    state = await adapter.state("s")
    assert state.ticket == RunTicket("s", "ordinary-after-replay")
    await adapter.stop(state.ticket)
    stop.assert_awaited_once_with(transport, RunTicket("s", "ordinary-after-replay"))
    client.request.assert_awaited_once_with("state", {"session_id": "s"})


@pytest.mark.asyncio
@pytest.mark.parametrize("message", [None, "", "  ", "A-001"])
async def test_plain_child_answer_uses_go_state_and_actual_internal_transport(monkeypatch, message):
    import json
    import httpx
    from blade_agent.host.runner_port import RunTicket
    from blade_agent.server.runner_client import RunnerInternalClient

    calls = []
    answered = False
    def respond(request):
        nonlocal answered
        operation = request.url.path.rsplit("/", 1)[-1]
        body = json.loads(request.content)
        calls.append((operation, body))
        if operation == "state":
            # Keep a second question pending after the first answer, to prove
            # the resume submission cannot auto-answer another child.
            return httpx.Response(200, json={"status":"waiting_for_input", "admission_log_seq":12,
                "pending_child_question":{"tool_call_id":"next-child" if answered else "child-question"}})
        assert operation == "answer"
        answered = True
        assert body["answer"] == {"tool_call_id":"child-question", "custom":{"0":"A-001"}, "answer":"A-001"}
        return httpx.Response(200, json={"run_id":"fixed", "branch_tip":"durable-answer", "admission_log_seq":11})
    monkeypatch.setattr("blade_agent.server.service_auth._load_or_create_key", lambda: b"f"*32)
    client = RunnerInternalClient()
    await client._client.aclose()
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    direct = AsyncMock(return_value=RunTicket("s", "fixed"))
    monkeypatch.setattr(runner_adapter, "submit_run", direct)
    adapter = RunnerAdapter(object(), object(), client, object())
    request = RunnerRequest("s", "u", {"message":message,"branch_tip":"question-tip"}, run_id="fixed")
    try:
        if message != "A-001":
            with pytest.raises(ValueError, match="回答"):
                await adapter.submit(request)
            assert [op for op, _ in calls] == ["state"]
            direct.assert_not_called()
        else:
            assert await adapter.submit(request) == RunTicket("s", "fixed")
            assert [op for op, _ in calls] == ["state", "answer", "state"]
            assert calls[0][1] == {"session_id":"s", "branch_tip":"question-tip", "include_pending": True}
            assert direct.call_args.kwargs["input"].start_reason == "ask-user-resume"
            assert direct.call_args.kwargs["input"].branch_tip == "durable-answer"
            assert direct.call_args.kwargs["expected_admission_log_seq"] == 11
            assert calls[-1][1]["branch_tip"] == "durable-answer"
    finally:
        await client.close()
