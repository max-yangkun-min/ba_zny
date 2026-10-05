"""The runner observation API reuses the real store without blocking asyncio."""
from __future__ import annotations

import asyncio
import json
import threading
import time
from types import SimpleNamespace

from fastapi import FastAPI
import httpx
import pytest
import sqlalchemy as sa
from starlette.requests import Request

from blade_agent.host.db_models import LlmCallMetric
from blade_agent.host.sessions import PayloadLogStore, SessionManager
from blade_agent.server import deps, runner_payloads, service_auth
from blade_agent.server.routes import internal_runner
from tests._helpers.history import bind_offline_history


@pytest.mark.asyncio
async def test_disconnected_observation_is_not_enqueued(monkeypatch):
    messages = iter([
        {"type": "http.request", "body": b'{"request_body":', "more_body": True},
        {"type": "http.disconnect"},
    ])

    async def receive():
        return next(messages)

    async def unexpected_enqueue(*args):
        pytest.fail("A partial observation must not reach the payload store")

    monkeypatch.setattr(internal_runner, "enqueue_attempt", unexpected_enqueue)
    request = Request({"type": "http", "method": "POST", "path": "/internal/runner/llm-attempt"}, receive)
    assert await internal_runner.record_llm_attempt(request, _service=None, engine=None) == {"accepted": False}


@pytest.mark.asyncio
async def test_payload_api_prepares_and_writes_off_event_loop(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path / "workspace")
    bind_offline_history(manager)
    manager.create_session("s1", "payload", user_id="alice")
    store = PayloadLogStore.for_workspace(manager.workspace)
    loop_thread = threading.get_ident()
    entered, release = threading.Event(), threading.Event()
    observed = []

    def get_session(sid):
        assert threading.get_ident() != loop_thread
        result = manager.index.get(sid)
        entered.set()
        assert release.wait(2)
        return result

    engine = SimpleNamespace(get_session=get_session, _payload_log_store=store)
    app = FastAPI()
    app.include_router(internal_runner.router)
    app.dependency_overrides[deps.get_engine] = lambda: engine
    service_auth.configure(manager.workspace)
    auth = {"Authorization": "Bearer " + service_auth._load_or_create_key().hex()}
    data = {"id": "a" * 32, "session_id": "s1", "user_id": "alice", "chat_run_id": "run",
            "loop_name": "root", "source": "sdk", "call_role": "main", "model": "fixture",
            "request_body": {"messages": [{"role": "system", "content": "private system prompt"}]},
            "request_url": "http://127.0.0.1/chat/completions", "started_at": "2026-10-01T00:00:00+00:00",
            "finished_at": "2026-10-01T00:00:01+00:00", "duration_ms": 1000,
            "response": {"usage": {"prompt_tokens": 10, "completion_tokens": 2}, "content_len": 2}}
    raw = json.dumps(data).encode()
    real_loads, real_write = runner_payloads.json.loads, store._bodies.write

    def parse(value, *args, **kwargs):
        if value == raw:
            assert threading.get_ident() != loop_thread
            observed.append("parse")
        return real_loads(value, *args, **kwargs)

    def write(*args):
        assert threading.get_ident() != loop_thread
        observed.append("file")
        return real_write(*args)

    def sql_started(*args):
        assert threading.get_ident() != loop_thread
        observed.append("sql")

    monkeypatch.setattr(runner_payloads.json, "loads", parse)
    monkeypatch.setattr(store._bodies, "write", write)
    database = store._sessionmaker.kw["bind"]
    sa.event.listen(database, "before_cursor_execute", sql_started)
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://local") as client:
            pending = asyncio.create_task(client.post("/internal/runner/llm-attempt", content=raw, headers=auth))
            assert await asyncio.to_thread(entered.wait, 1)
            before = time.monotonic()
            await asyncio.sleep(0.02)
            assert time.monotonic() - before < 0.15
            assert not pending.done()
            release.set()
            response = await pending
            assert response.status_code == 200, response.text
            await store.close_session("s1")
            assert {"parse", "file", "sql"} <= set(observed)
            assert (await client.post("/internal/runner/llm-attempt", json=data)).status_code == 401
            assert (await client.post("/internal/runner/llm-attempt", json={**data, "user_id": "other"}, headers=auth)).status_code == 404
            assert (await client.post("/internal/runner/llm-attempt", json={**data, "headers": {"Authorization": "must-not-store"}}, headers=auth)).status_code == 422
    finally:
        release.set()
        sa.event.remove(database, "before_cursor_execute", sql_started)
        await store.aclose()
    with store._sessionmaker() as session:
        assert session.scalar(sa.select(sa.func.count()).select_from(LlmCallMetric)) == 1
        metric = session.execute(sa.select(LlmCallMetric)).scalar_one()
        assert metric.source == "sdk" and metric.chat_run_id == "run"
    payload = store.get_payload("s1", data["id"])
    assert payload["request_body"] == data["request_body"]
    assert not (manager.session_root("s1") / ".payloads").exists()
