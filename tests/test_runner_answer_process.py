"""Public answer ownership and immutable receipts across the Python/Go boundary."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import json
import re
import socket
from types import SimpleNamespace
from unittest.mock import AsyncMock

from fastapi import FastAPI, HTTPException
import httpx
import pytest
import pytest_asyncio
import socketio
import uvicorn

from blade_agent.host.runner_port import RunnerRequest, RunResult, RunTicket
from blade_agent.server import runner_adapter, socketio_chat_handlers as chat, socketio_handlers
from blade_agent.server.routes import extension_chat
from tests.test_runner_checkpoint_process import (
    checkpoint_binary as checkpoint_binary,
    checkpoint_service as checkpoint_service,
)

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


async def _write_record(fixture, record):
    return await fixture.runner_client.request("history/write", {
        "session_id": "s1", "command_id": "fixture-" + str(record.get("id") or record["kind"]),
        "kind": "AppendRecord", "write": {"record": record},
    })


def _answer_records(fixture):
    history = fixture.manager.history_dir("s1") / "session.jsonl"
    return [record for line in history.read_text().splitlines()
            if (record := json.loads(line)).get("kind") == "ask_user_answer"]


@pytest_asyncio.fixture
async def answer_boundary(checkpoint_service, monkeypatch):
    fixture = checkpoint_service
    # A current child question exercises both explicit answer and plain-text
    # answer detection through Go's actual authoritative state endpoint.
    records = [
        {"kind": "run_start", "run_id": "waiting", "run_spec": {"branch_tip": fixture.assistant}},
        {"kind": "message", "id": "fork", "parent_id": fixture.assistant, "loop_name": "root",
         "message": {"role": "assistant", "tool_calls": [
             {"id": "fork-call", "function": {"name": "ForkAgent", "arguments": "{}"}}]}},
        {"kind": "loop_started", "loop_name": "agent:child", "loop_spec": {"parent_tool_call_id": "fork-call"}},
        {"kind": "message", "id": "question", "parent_id": "fork", "loop_name": "agent:child",
         "message": {"role": "assistant", "tool_calls": [
             {"id": "ask-child", "function": {"name": "AskUserQuestion", "arguments": "{}"}}]}},
        {"kind": "child_pause", "loop_name": "root", "parent_tip": "fork", "data": {
            "child_loop_name": "agent:child", "child_pause_tool_call_id": "ask-child",
            "parent_fork_tool_call_id": "fork-call", "pause_tool_data": {
                "tool_call_id": "ask-child", "source_loop": {"name": "agent:child"},
                "parent_fork_tool_call_id": "fork-call"}}},
        {"kind": "run_end", "run_id": "waiting", "status": "waiting_for_input",
         "pause_tool_data": {"tool_call_id": "ask-child", "source_loop": {"name": "agent:child"}}},
    ]
    for record in records:
        await _write_record(fixture, record)
    adapter = fixture.engine.runner
    calls = []

    async def record_request(request):
        calls.append((request.url.path.rsplit("/", 1)[-1], json.loads(request.content)))

    async def deliver(*args, **kwargs):
        # Execution is intentionally held at the delivery boundary. The
        # history append and receipt have crossed the real authenticated HTTP
        # connection, but no runner or model is needed to test classification.
        records = _answer_records(fixture)
        assert len(records) == 1
        assert kwargs["run_id"] == records[0]["run_id"]
        assert kwargs["input"].branch_tip == records[0]["id"]
        assert kwargs["expected_admission_log_seq"] == records[0]["log_seq"]
        calls.append(("deliver", kwargs))
        return RunTicket(kwargs["session_id"], kwargs["run_id"])

    direct, waited = AsyncMock(side_effect=deliver), AsyncMock(side_effect=deliver)
    monkeypatch.setattr(runner_adapter, "submit_run", direct)
    monkeypatch.setattr("blade_agent.server.runner_lifecycle.submit_waited_run", waited)
    fixture.runner_client._client.event_hooks["request"].append(record_request)
    monkeypatch.setattr(adapter, "observe_end", AsyncMock(return_value=RunResult(status="completed", finish_reason="stop")))
    monkeypatch.setattr(adapter, "wait_end", AsyncMock(return_value=RunResult(status="completed", finish_reason="stop")))
    yield SimpleNamespace(**vars(fixture), adapter=adapter, calls=calls, direct=direct, waited=waited)


@pytest_asyncio.fixture
async def public_answer(answer_boundary, monkeypatch):
    fixture = answer_boundary
    background = {}
    queue = SimpleNamespace(is_run_active=AsyncMock(return_value=False),
                            store=SimpleNamespace(is_paused=lambda sid: False),
                            on_run_finished=AsyncMock())
    runtime = SimpleNamespace(runtime_type="daemon", runtime_state="active")
    index = SimpleNamespace(get=lambda sid: runtime, get_including_closed=lambda sid: runtime)
    monkeypatch.setattr(fixture.engine, "ensure_user_home_async", AsyncMock())
    monkeypatch.setattr(fixture.engine, "get_session_sandbox", lambda sid: None)
    monkeypatch.setattr(fixture.engine, "release_session_runtime_after_chat", AsyncMock())
    for module in (chat, socketio_handlers, extension_chat):
        if hasattr(module, "get_engine"):
            monkeypatch.setattr(module, "get_engine", lambda: fixture.engine)
        if hasattr(module, "get_background_sessions"):
            monkeypatch.setattr(module, "get_background_sessions", lambda: background)
        if hasattr(module, "get_session_message_queue"):
            monkeypatch.setattr(module, "get_session_message_queue", lambda: queue)
        if hasattr(module, "get_session_runtime_index"):
            monkeypatch.setattr(module, "get_session_runtime_index", lambda: index)
    monkeypatch.setattr(chat, "_is_session_owned_by_current_service", AsyncMock(return_value=(True, None)))
    monkeypatch.setattr(chat, "_require_session_owner", AsyncMock(return_value=True))
    monkeypatch.setattr(chat, "_refresh_session_access_host", AsyncMock())
    monkeypatch.setattr(chat, "_license_ok", AsyncMock(return_value=True))
    monkeypatch.setattr(chat, "reconcile_app_background_refs", AsyncMock())
    monkeypatch.setattr(chat, "get_app_cli_runtime", lambda *args, **kwargs: {})
    monkeypatch.setattr(chat, "clear_app_context", lambda *args: None)
    monkeypatch.setattr(chat, "referenced_app_context_snapshots", lambda *args: [])
    monkeypatch.setattr(chat, "get_runtime_env_store", lambda: None)

    async def settle(*args, after_settle=None):
        # The delivery spy does not register a business waiter.
        await after_settle()

    monkeypatch.setattr(chat, "settle_owned_run", settle)
    monkeypatch.setattr(extension_chat, "authenticate_request", AsyncMock(return_value=SimpleNamespace(user_id="u", token="fixture")))
    monkeypatch.setattr(extension_chat, "_is_browser_extension_session", lambda session: True)
    monkeypatch.setattr(extension_chat, "get_registry_pat_for_user_async", AsyncMock(return_value="fixture"))
    sio = socketio.AsyncServer(async_mode="asgi", ping_interval=1, ping_timeout=1)
    chat.register_chat_send_handler(sio)
    monkeypatch.setattr(extension_chat, "get_socketio_server", lambda: sio)

    @sio.on("connect")
    async def connect(sid, environ, auth):
        await sio.save_session(sid, {"user_id": "u"})
        return True

    app = FastAPI()
    app.include_router(extension_chat.router)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(socketio.ASGIApp(sio, app), log_level="error", lifespan="off", ws="none"))
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    wire = socketio.AsyncClient()
    errors = []
    wire.on("system:error", lambda error: errors.append(error))
    try:
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(.01)
        await wire.connect(url, transports=["polling"])
        async with httpx.AsyncClient(base_url=url) as public:
            yield SimpleNamespace(**vars(fixture), wire=wire, public_http=public,
                                  background=background, errors_seen=errors)
    finally:
        for task in tuple(background.values()):
            task.cancel()
        if background:
            await asyncio.gather(*tuple(background.values()), return_exceptions=True)
        await sio.eio.disconnect()
        if wire.connected:
            await wire.disconnect()
        await sio.shutdown()
        server.should_exit = True
        await asyncio.wait_for(serving, 5)
        listener.close()


@pytest.mark.parametrize("entrypoint,headless", [("socket", False), ("socket", True), ("extension", False)])
@pytest.mark.parametrize("explicit", [False, True], ids=["plain-child-answer", "explicit-answer"])
async def test_public_answer_persists_restart_classification_and_receipt(public_answer, entrypoint, headless, explicit):
    fixture = public_answer
    body = {"message": "A-001"}
    if explicit:
        body["askuser_answer"] = {"tool_call_id": "ask-child", "answer": "A-001", "custom": {"0": "A-001"}}
    if entrypoint == "socket":
        ack = await fixture.wire.call("chat:send", {
            **body, "session_id": "s1", "headless": headless,
            "client_request_id": "public-answer-request", "branch_tip": "question",
        }, timeout=5)
        assert ack["status"] == "accepted", ack
    else:
        response = await fixture.public_http.post("/api/browser-extension/sessions/s1/send", json=body)
        assert response.status_code == 202, response.text
    async with asyncio.timeout(5):
        while fixture.background:
            await asyncio.sleep(.01)
    assert not fixture.errors_seen
    delivery = fixture.waited if headless else fixture.direct
    delivery.assert_awaited_once()
    (fixture.direct if headless else fixture.waited).assert_not_awaited()
    record, = _answer_records(fixture)
    request, = [body for operation, body in fixture.calls if operation == "answer"]
    assert request["resume_on_restart"] is (not headless)
    assert record["resume_on_restart"] is (not headless)
    assert request["run_id"] == record["run_id"]
    assert record["data"]["answer"] == "A-001"
    kwargs = delivery.await_args.kwargs
    assert kwargs["input"].start_reason == "ask-user-resume"
    assert fixture.calls[-1][0] == "deliver"
    assert fixture.calls[-2] == ("state", {"session_id": "s1", "branch_tip": record["id"], "include_pending": True})
    if entrypoint == "socket":
        assert re.fullmatch(r"run_[0-9a-f]+", record["run_id"])
        assert ack["chat_run_id"] == record["run_id"]
        assert kwargs["input"].client_request_id == "public-answer-request"
    else:
        assert re.fullmatch(r"[0-9a-f]{32}", record["run_id"])
    if headless:
        assert kwargs["owner"] == "headless:" + record["run_id"]


@pytest.mark.parametrize("owner", [None, "board:1"])
async def test_lost_prepare_response_retries_saved_receipt_before_single_delivery(answer_boundary, owner):
    fixture = answer_boundary
    request = RunnerRequest("s1", "u", {"message": "A-001", "branch_tip": "question",
                                      "client_request_id": "answer-request"}, run_id="original-request-run")
    answer = {"tool_call_id": "ask-child", "answer": "A-001"}
    receipts = []

    async def lose_first_answer_response(response):
        if response.request.url.path.endswith("/answer"):
            await response.aread()
            receipts.append(response.json())
            if len(receipts) == 1:
                raise httpx.ReadError("answer committed before connection dropped", request=response.request)

    fixture.runner_client._client.event_hooks["response"].append(lose_first_answer_response)
    with pytest.raises(httpx.ReadError, match="committed"):
        await fixture.adapter.answer(request, answer, owner=owner)
    assert [operation for operation, _ in fixture.calls] == ["answer"]
    fixture.direct.assert_not_awaited()
    fixture.waited.assert_not_awaited()
    saved, = _answer_records(fixture)
    assert saved["run_id"] == request.run_id
    assert saved["resume_on_restart"] is (owner is None)

    ticket = await fixture.adapter.answer(request, answer, owner=owner)
    assert ticket == RunTicket("s1", request.run_id)
    assert receipts == [receipts[0], receipts[0]]
    assert receipts[0] == {"run_id": saved["run_id"], "branch_tip": saved["id"], "admission_log_seq": saved["log_seq"]}
    assert [operation for operation, _ in fixture.calls] == ["answer", "answer", "state", "deliver"]
    delivery = fixture.direct if owner is None else fixture.waited
    delivery.assert_awaited_once()
    assert delivery.await_args.kwargs["input"].client_request_id == "answer-request"

    # A new public run ID must not submit the already prepared run again, and
    # even a retry proposing the opposite ownership cannot reclassify history.
    with pytest.raises(HTTPException) as caught:
        await fixture.adapter.answer(replace(request, run_id="different-request-run"), answer,
                                     owner="board:2" if owner is None else None)
    assert caught.value.status_code == 409
    assert [operation for operation, _ in fixture.calls][-1] == "answer"
    delivery.assert_awaited_once()
    assert _answer_records(fixture) == [saved]
    assert receipts == [receipts[0]] * 3
