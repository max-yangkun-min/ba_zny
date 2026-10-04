"""Manual compaction admission, durable result and maintenance ownership."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from blade_agent.host.orchestrator.chat_compaction import ManualCompactionConflictError
from blade_agent.host.runner_port import RunState, RunTicket, RunBusyError
from blade_agent.host.sessions import SessionManager
from blade_agent.server import runner_dispatch
from blade_agent.server.routes import sessions as session_routes
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine,
    run_go_context_test,
    run_go_context_turn,
)


def _manual_engine(tmp_path):
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("s1", "manual compact", user_id="user-1")
    history = manager.history_store("s1")
    for role, text in (("user", "old task"), ("assistant", "old reply"),
                       ("user", "current task"), ("assistant", "current reply")):
        history.append({"kind": "message", "loop_name": "root", "message": {"role": role, "content": text}})
    engine = make_context_engine(tmp_path, manager)
    engine._config.compaction_ratio = .75
    port = SimpleNamespace(
        state=AsyncMock(return_value=RunState("s1")),
        submit=AsyncMock(return_value=RunTicket("s1", "manual-ticket")),
        observe_compaction=AsyncMock(), stop=AsyncMock(),
    )
    engine.set_runner(port)
    return engine, port


def _live_port(engine, port, binary, monkeypatch):
    runs = []

    async def submit(request, *, owner=None):
        assert owner is None
        assert request.session_id == "s1" and request.user_id == "user-1"
        assert request.input == {"message": None, "start_reason": "manual-compaction"}
        probe = await run_go_context_turn(
            engine, binary, "s1", None, "manual summary", monkeypatch,
            run_input={"start_reason": "manual-compaction"},
        )
        starts = [record for record in probe["records"] if record["kind"] == "run_start"]
        ticket = RunTicket("s1", starts[-1]["run_id"])
        runs.append(probe)
        return ticket

    port.submit.side_effect = submit
    async def observe(ticket):
        return await runner_dispatch.observe_compaction_end(
            ticket, engine.session_manager.history_dir("s1") / "session.jsonl",
        )
    port.observe_compaction.side_effect = observe
    return runs


@pytest.mark.process
@pytest.mark.asyncio
async def test_run_manual_compaction_happy_path_returns_compaction_result(tmp_path, monkeypatch, go_replay_baseline_binary):
    engine, port = _manual_engine(tmp_path)
    runs = _live_port(engine, port, go_replay_baseline_binary, monkeypatch)
    result = await engine.run_manual_compaction("s1")
    assert result["compaction_id"] and result["new_branch_tip"]
    assert "manual summary" in result["summary_text"]
    assert result["tokens_before"] > 0 and result["tokens_after"] >= 0
    assert isinstance(result["archived_files"], list)
    assert runs[-1]["records"][-1]["compaction_run"] is True
    assert runs[-1]["records"][-1]["status"] == "completed"
    port.observe_compaction.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_manual_compaction_can_trigger_without_waiting(tmp_path):
    engine, port = _manual_engine(tmp_path)
    assert await engine.run_manual_compaction("s1", wait=False) == {"status": "accepted", "run_id": port.submit.return_value.run_id}
    request = port.submit.await_args.args[0]
    assert request.input["start_reason"] == "manual-compaction" and request.input["message"] is None
    port.observe_compaction.assert_not_awaited()
    assert not hasattr(engine, "_compaction_tasks")


@pytest.mark.process
@pytest.mark.asyncio
async def test_manual_compaction_failure_after_ack_emits_one_terminal_event():
    # Old arbitrary callbacks that pre-emitted start/error are gone. A real
    # admitted Go run now writes one failure and R5 derives one safe terminal.
    await run_go_context_test("^TestS1ManualCompactionHasOneSanitizedTerminalNotification$/failure$")


@pytest.mark.process
@pytest.mark.asyncio
async def test_manual_compaction_cancel_before_terminal_emits_abort():
    await run_go_context_test("^TestS1ManualCompactionHasOneSanitizedTerminalNotification$/cancel$")


@pytest.mark.process
@pytest.mark.asyncio
async def test_manual_success_has_no_second_failure_branch(tmp_path, monkeypatch, go_replay_baseline_binary):
    engine, port = _manual_engine(tmp_path)
    runs = _live_port(engine, port, go_replay_baseline_binary, monkeypatch)
    result = await engine.run_manual_compaction("s1")
    compactions = [record for record in runs[-1]["records"] if record["kind"] == "compaction"]
    assert len(compactions) == 1
    assert compactions[0]["id"] == result["new_branch_tip"]
    assert compactions[0].get("message") and compactions[0]["data"].get("status") not in {"failed", "interrupted"}


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_disabled_when_compaction_is_off(tmp_path):
    engine, port = _manual_engine(tmp_path)
    engine._config.compaction_ratio = 0
    assert await engine.run_manual_compaction("s1") == {"status": "disabled", "message": "压缩已禁用（COMPACTION_RATIO=0）"}
    port.submit.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_409_when_chat_is_running(tmp_path, monkeypatch):
    engine, port = _manual_engine(tmp_path)
    port.state.return_value = RunState("s1", "chat-run", "running")
    monkeypatch.setattr(session_routes, "get_engine", lambda: engine)
    with pytest.raises(HTTPException) as rejected:
        await session_routes.compact_session("s1", user_id="user-1")
    assert rejected.value.status_code == 409
    assert "对话" in rejected.value.detail
    port.submit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("wait", [False, True], ids=["socket", "rest"])
async def test_manual_compaction_busy_submit_keeps_conflict_response(tmp_path, monkeypatch, wait):
    engine, port = _manual_engine(tmp_path)
    port.submit.side_effect = RunBusyError(RunTicket("s1", "compaction-race"))
    monkeypatch.setattr(session_routes, "get_engine", lambda: engine)
    with pytest.raises(HTTPException if wait else ManualCompactionConflictError) as rejected:
        if wait:
            await session_routes.compact_session("s1", user_id="user-1")
        else:
            await engine.run_manual_compaction("s1", wait=False)
    assert rejected.value.status_code == 409
    port.observe_compaction.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_409_during_checkpoint_restore(tmp_path):
    engine, port = _manual_engine(tmp_path)
    port.state.return_value = RunState("s1", "previous-chat", "completed", busy=True)
    with pytest.raises(ManualCompactionConflictError) as rejected:
        await engine.run_manual_compaction("s1")
    assert rejected.value.status_code == 409
    port.submit.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_409_while_chat_is_preparing(tmp_path):
    engine, port = _manual_engine(tmp_path)
    port.state.return_value = RunState("s1", busy=True)
    with pytest.raises(ManualCompactionConflictError) as rejected:
        await engine.run_manual_compaction("s1")
    assert rejected.value.status_code == 409
    port.submit.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_manual_compaction_returns_409_when_same_session_is_already_compacting(tmp_path):
    engine, port = _manual_engine(tmp_path)
    port.state.return_value = RunState("s1", "prior-chat", "completed", maintenance_run_id="manual-run")
    with pytest.raises(ManualCompactionConflictError) as rejected:
        await engine.run_manual_compaction("s1")
    assert rejected.value.status_code == 409 and "整理" in str(rejected.value)
    port.submit.assert_not_awaited()


@pytest.mark.asyncio
async def test_chat_rejects_new_run_while_manual_compaction_is_active(tmp_path, monkeypatch):
    import json
    import httpx
    from blade_agent.server import service_auth
    from blade_agent.server.runner_adapter import RunnerAdapter
    from blade_agent.server.runner_client import RunnerInternalClient

    engine, _ = _manual_engine(tmp_path)
    monkeypatch.setattr(engine, "ensure_user_home_async", AsyncMock())
    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: b"fixture-service-key")
    requests = []

    def state_response(request):
        assert request.url.path == "/api/internal/runner/state"
        assert json.loads(request.content) == {"session_id": "s1", "include_pending": True}
        requests.append(request)
        return httpx.Response(200, json={
            "run_id": "prior-chat", "status": "completed", "busy": True,
            "maintenance_run_id": "manual-run", "log_seq": 12,
        })

    client = RunnerInternalClient("http://runner.fixture")
    await client.close()
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(state_response))
    redis = SimpleNamespace(eval=AsyncMock())
    engine.set_runner(RunnerAdapter(engine, redis, client, SimpleNamespace()))
    try:
        with pytest.raises(RunBusyError) as rejected:
            await engine._chat("s1", "new request")
        assert rejected.value.status_code == 409
        assert str(rejected.value) == "会话正在执行其他操作，请稍后重试"
        assert len(requests) == 1
        redis.eval.assert_not_awaited()
    finally:
        await client.close()


@pytest.mark.process
@pytest.mark.asyncio
async def test_completed_manual_compaction_allows_another_request(tmp_path, monkeypatch, go_replay_baseline_binary):
    engine, port = _manual_engine(tmp_path)
    runs = _live_port(engine, port, go_replay_baseline_binary, monkeypatch)
    first = await engine.run_manual_compaction("s1")
    manager = engine.session_manager
    manager.invalidate_history_cache("s1")
    for role, text in (("user", "another task"), ("assistant", "another reply")):
        await asyncio.to_thread(manager.history_store("s1").append, {"kind": "message", "loop_name": "root", "message": {"role": role, "content": text}})
    second = await engine.run_manual_compaction("s1")
    assert first["compaction_id"] != second["compaction_id"]
    assert first["new_branch_tip"] != second["new_branch_tip"]
    assert len(runs) == 2 and not hasattr(engine, "_compaction_tasks")


@pytest.mark.process
@pytest.mark.asyncio
async def test_runner_state_exposes_real_lock_without_changing_business_status():
    await run_go_context_test(
        "^Test(S1RunnerStateReportsOwnedPreparationWithoutMutatingHistory|ManualCompactionStateKeepsBusinessStatusAndSeparateTicket)$",
        package="./internal/server",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(("reason", "status"), [("busy", 409), ("invalid_request", 500)])
async def test_public_rest_manual_admission_rejection_keeps_conflict(tmp_path, monkeypatch, reason, status):
    import httpx
    from fastapi import FastAPI

    engine, port = _manual_engine(tmp_path)
    ticket = port.submit.return_value
    await asyncio.to_thread(engine.session_manager.history_store("s1").append, {
        "kind": "run_rejected", "run_id": ticket.run_id,
        "start_reason": "manual-compaction", "reason": reason,
    })

    async def observe(accepted):
        return await runner_dispatch.observe_compaction_end(
            accepted, engine.session_manager.history_dir("s1") / "session.jsonl",
        )

    port.observe_compaction.side_effect = observe
    monkeypatch.setattr(session_routes, "get_engine", lambda: engine)
    app = FastAPI()
    app.include_router(session_routes.router)
    app.dependency_overrides[session_routes.get_current_user_id] = lambda: "user-1"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://public") as public:
        response = await public.post("/api/sessions/s1/compact")
    assert response.status_code == status, response.text
    port.submit.assert_awaited_once()
    port.observe_compaction.assert_awaited_once_with(ticket)
