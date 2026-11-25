from __future__ import annotations

import asyncio
import json
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
import sqlalchemy as sa

from blade_agent.host.runner_port import RunTicket
from blade_agent.server.scheduled_tasks import ScheduledTaskStore
from blade_agent.server.scheduler import SchedulerService


class FakeEngine:
    def __init__(
        self,
        *,
        fail_chat: bool = False,
        fail_create: bool = False,
        chat_result: Any = None,
        chat_started: asyncio.Event | None = None,
        block_chat: asyncio.Event | None = None,
    ) -> None:
        self.fail_chat = fail_chat
        self.fail_create = fail_create
        self.chat_result = chat_result
        self.chat_started = chat_started
        self.block_chat = block_chat
        self.created: list[dict[str, Any]] = []
        self.create_thread_ids: list[int] = []
        self.chats: list[dict[str, Any]] = []

    def create_session(
        self,
        intent: str = "",
        *,
        user_id: str | None = None,
        model: str | None = None,
        skip_confirmations: bool = False,
        pre_workspace_hook=None,
        **kwargs,
    ) -> str:
        if self.fail_create:
            raise RuntimeError("create failed")
        self.create_thread_ids.append(threading.get_ident())
        session_id = f"session-{len(self.created) + 1}"
        self.created.append({"intent": intent, "user_id": user_id, "model": model,
                             "skip_confirmations": skip_confirmations})
        if pre_workspace_hook:
            pre_workspace_hook(session_id, None)
        return session_id

    def _build_sandbox_service_provider(self, user_id):
        return self.provider

    async def run_deferred_solution_init(self, session_id: str) -> None:
        pass

    async def chat(self, session_id: str | None, message: str, **kwargs: Any) -> None:
        if self.fail_chat:
            raise RuntimeError("chat failed")
        with self.runner.db.begin() as conn:
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,'waiting')"),
                         dict(sid=session_id, rid=kwargs["run_id"], owner=kwargs["run_owner"]))
        self.chats.append({"session_id": session_id, "message": message, **kwargs})
        if self.chat_started is not None:
            self.chat_started.set()
        if self.block_chat is not None:
            await self.block_chat.wait()
        result = self.chat_result or SimpleNamespace(status="completed")
        _append_terminal(self.runner, RunTicket(session_id, kwargs["run_id"]), result.status)
        return result


@pytest.fixture
def store(tmp_path: Path) -> ScheduledTaskStore:
    return ScheduledTaskStore(tmp_path / "store.sqlite")


@pytest.fixture(autouse=True)
def runner_database(store, monkeypatch):
    engine = store._sessionmaker.kw["bind"]
    with engine.begin() as conn:
        conn.execute(sa.text("CREATE TABLE IF NOT EXISTS session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
    runner = SimpleNamespace(
        db=engine,
        history_path=lambda sid: Path(engine.url.database).parent / f"{sid}.jsonl",
    )
    runner.stop = AsyncMock(side_effect=lambda ticket: _append_terminal(runner, ticket, "interrupted"))
    monkeypatch.setattr(FakeEngine, "runner", runner, raising=False)
    monkeypatch.setattr(FakeEngine, "provider", SimpleNamespace(
        execute_command=AsyncMock(return_value=SimpleNamespace(output="new file", exit_code=1, timed_out=False)),
        disconnect=AsyncMock(),
    ), raising=False)
    monkeypatch.setattr(FakeEngine, "session_manager", SimpleNamespace(index=SimpleNamespace(bind_scheduled_task=lambda *args: None)), raising=False)
    monkeypatch.setattr("blade_agent.server.scheduler.record_sandbox_session", lambda *args: None)
    monkeypatch.setattr("blade_agent.server.scheduler.validate_creation_limits", lambda *args, **kw: None)


def _append_terminal(runner, ticket, status):
    with runner.history_path(ticket.session_id).open("a") as stream:
        stream.write(json.dumps({
            "kind": "run_end", "run_id": ticket.run_id,
            "status": status, "finish_reason": "stop",
        }) + "\n")


def _now() -> datetime:
    return datetime(2026, 5, 22, 0, 0, tzinfo=timezone.utc)


@pytest.mark.asyncio
async def test_scheduler_triggers_session_chat_and_completes_run(
    store: ScheduledTaskStore,
) -> None:
    engine = FakeEngine()
    scheduler = SchedulerService(store=store, engine=engine)  # type: ignore[arg-type]
    task = store.create(
        "u1",
        title="A",
        prompt="run report",
        cron="*/30 * * * *", script="exit 1",
        now=_now(),
    )

    await scheduler.tick(datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc))
    await scheduler.wait_for_runs()

    runs = store.list_runs("u1", task.id)
    assert [run.status for run in runs] == ["completed"]
    assert engine.created == [
        {"intent": "A", "user_id": "u1", "model": None, "skip_confirmations": False}
    ]
    assert engine.chats[0]["session_id"] == "session-1"
    assert engine.chats[0]["message"] == "run report"
    assert engine.chats[0]["event_handler"] is None
    assert engine.chats[0]["start_reason"] == "background"
    assert engine.create_thread_ids[0] != threading.get_ident()


@pytest.mark.asyncio
async def test_scheduler_starts_when_previous_run_is_still_running(
    store: ScheduledTaskStore,
) -> None:
    engine = FakeEngine()
    scheduler = SchedulerService(store=store, engine=engine)  # type: ignore[arg-type]
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())
    store.create_run(task.id, "u1", session_id="old-session", triggered_at=_now())

    await scheduler.tick(datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc))
    await scheduler.wait_for_runs()

    runs = store.list_runs("u1", task.id)
    assert [run.status for run in runs] == ["completed", "running"]
    assert len(engine.created) == 1
    assert len(engine.chats) == 1


@pytest.mark.asyncio
async def test_scheduler_marks_chat_failure(
    store: ScheduledTaskStore,
) -> None:
    engine = FakeEngine(fail_chat=True)
    scheduler = SchedulerService(store=store, engine=engine)  # type: ignore[arg-type]
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())

    await scheduler.tick(datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc))
    await scheduler.wait_for_runs()

    runs = store.list_runs("u1", task.id)
    assert [run.status for run in runs] == ["failed"]
    assert runs[0].error == "chat failed"


@pytest.mark.asyncio
async def test_scheduler_marks_non_completed_chat_result_failed(
    store: ScheduledTaskStore,
) -> None:
    engine = FakeEngine(
        chat_result=SimpleNamespace(
            status="paused",
            finish_reason="approval_required",
            pause_tool={"name": "Bash"},
        )
    )
    scheduler = SchedulerService(store=store, engine=engine)  # type: ignore[arg-type]
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())

    await scheduler.tick(datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc))
    await scheduler.wait_for_runs()

    runs = store.list_runs("u1", task.id)
    assert [run.status for run in runs] == ["failed"]
    assert runs[0].error == "paused: tool approval required for Bash"


@pytest.mark.asyncio
async def test_scheduler_run_continues_after_tick_failure(
    store: ScheduledTaskStore,
) -> None:
    scheduler = SchedulerService(
        store=store,
        engine=FakeEngine(),  # type: ignore[arg-type]
        tick_seconds=0.01,
    )
    calls = 0

    async def tick_failure_then_stop() -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("sqlite failed")
        scheduler.stop()

    scheduler.tick = tick_failure_then_stop  # type: ignore[method-assign]

    await asyncio.wait_for(scheduler.run(), timeout=1)

    assert calls == 2


@pytest.mark.asyncio
async def test_scheduler_tick_continues_after_start_failure(
    store: ScheduledTaskStore,
) -> None:
    engine = FakeEngine()
    scheduler = SchedulerService(store=store, engine=engine)  # type: ignore[arg-type]
    first = store.create("u1", title="A", prompt="first", cron="*/30 * * * *", script="exit 1", now=_now())
    second = store.create("u1", title="B", prompt="second", cron="*/30 * * * *", script="exit 1", now=_now())
    started: list[str] = []

    async def start_claimed(task: Any, triggered_at: datetime) -> None:
        del triggered_at
        started.append(task.id)
        if task.id == first.id:
            raise RuntimeError("create run failed")

    scheduler._start_claimed = start_claimed  # type: ignore[method-assign]

    await scheduler.tick(datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc))

    assert started == [first.id, second.id]


@pytest.mark.asyncio
async def test_new_scheduler_preserves_live_creation_before_registration(store, monkeypatch):
    created = asyncio.Event()
    register = asyncio.Event()
    engine = FakeEngine()
    original_chat = engine.chat

    async def delayed_registration(*args, **kwargs):
        created.set()
        await register.wait()
        return await original_chat(*args, **kwargs)

    monkeypatch.setattr(engine, "chat", delayed_registration)
    first = SchedulerService(store=store, engine=engine)
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())
    await first.tick(datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc))
    await asyncio.wait_for(created.wait(), 2)
    run = store.list_runs("u1", task.id)[0]
    second_store = ScheduledTaskStore(store._db_path)
    second = SchedulerService(store=second_store, engine=FakeEngine())
    second.stop()
    try:
        for _ in range(2):
            await second.run()
            assert second_store.get_run("u1", run.id).status == "running"
        assert len(engine.created) == 1
    finally:
        register.set()
        await first.wait_for_runs()
    assert store.get_run("u1", run.id).status == "completed"


@pytest.mark.asyncio
async def test_scheduler_run_starts_due_task(
    store: ScheduledTaskStore,
) -> None:
    chat_started = asyncio.Event()
    engine = FakeEngine(chat_started=chat_started)
    scheduler = SchedulerService(
        store=store,
        engine=engine,  # type: ignore[arg-type]
        tick_seconds=3600,
    )
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())

    from blade_agent.server.db_models import ScheduledTaskRow
    with store._sessionmaker.begin() as db:
        db.execute(sa.update(ScheduledTaskRow).where(ScheduledTaskRow.id == task.id).values(expires_at=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat()))
    service_task = asyncio.create_task(scheduler.run())
    await asyncio.wait_for(chat_started.wait(), timeout=1)
    scheduler.stop()
    await asyncio.wait_for(service_task, timeout=1)
    await scheduler.wait_for_runs()

    runs = store.list_runs("u1", task.id)
    assert [run.status for run in runs] == ["completed"]
    assert engine.chats[0]["message"] == "run"


@pytest.mark.asyncio
async def test_scheduler_shutdown_cancels_active_runs(
    store: ScheduledTaskStore,
) -> None:
    chat_started = asyncio.Event()
    engine = FakeEngine(chat_started=chat_started, block_chat=asyncio.Event())
    scheduler = SchedulerService(store=store, engine=engine)  # type: ignore[arg-type]
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())

    await scheduler.tick(datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc))
    await chat_started.wait()
    await scheduler.shutdown()

    runs = store.list_runs("u1", task.id)
    assert [run.status for run in runs] == ["interrupted"]
    assert runs[0].error == "scheduler stopped"


@pytest.mark.asyncio
async def test_scheduler_cancel_retains_running_until_exact_terminal(store):
    from blade_agent.server.runner_lifecycle import get_owned_run_settlements

    started = asyncio.Event()
    engine = FakeEngine(chat_started=started, block_chat=asyncio.Event())
    engine.runner.stop = AsyncMock(side_effect=RuntimeError("stop delivery unavailable"))
    manager = get_owned_run_settlements(engine.runner)
    manager.grace_seconds = 0.02
    manager.retry_seconds = 0
    scheduler = SchedulerService(store=store, engine=engine)
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())
    await scheduler.tick(datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc))
    await started.wait()
    await scheduler.shutdown()
    run = store.list_runs("u1", task.id)[0]
    ticket = RunTicket(run.session_id, engine.chats[0]["run_id"])
    assert run.status == "running"
    assert engine.runner.stop.await_count >= 1
    with engine.runner.db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == "waiting"
    _append_terminal(engine.runner, RunTicket(run.session_id, "unrelated"), "completed")
    attempts = engine.runner.stop.await_count
    async with asyncio.timeout(3):
        while engine.runner.stop.await_count <= attempts:
            await asyncio.sleep(0)
    assert store.get_run("u1", run.id).status == "running"
    _append_terminal(engine.runner, ticket, "completed")
    async with asyncio.timeout(3):
        while manager.tasks:
            await asyncio.sleep(0)
    settled = store.get_run("u1", run.id)
    assert settled.status == "interrupted"
    assert settled.error == "scheduler stopped"


@pytest.mark.asyncio
async def test_scheduler_startup_preserves_all_registered_and_unknown_rows(store):
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())
    store.update("u1", task.id, enabled=False, now=_now())
    engine = FakeEngine()
    protected = []
    for state in ["waiting", "interrupted", "settled"]:
        run = store.create_run(task.id, "u1", session_id=state, triggered_at=_now())
        protected.append(run.id)
        with engine.runner.db.begin() as conn:
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,:state)"), {
                "sid": state, "rid": f"runner-{state}", "owner": f"scheduler:{run.id}", "state": state,
            })
    legacy = store.create_run(task.id, "u1", session_id="unregistered", triggered_at=_now())
    scheduler = SchedulerService(store=store, engine=engine)
    scheduler.stop()
    await scheduler.run()
    assert all(store.get_run("u1", run_id).status == "running" for run_id in protected)
    assert store.get_run("u1", legacy.id).status == "running"


@pytest.mark.asyncio
async def test_scheduler_store_only_startup_preserves_unknown_owner(tmp_path):
    store = ScheduledTaskStore(tmp_path / "standalone.sqlite")
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())
    run = store.create_run(task.id, "u1", session_id="unregistered", triggered_at=_now())
    scheduler = SchedulerService(store=store, engine=FakeEngine())
    scheduler.stop()
    await scheduler.run()
    assert store.get_run("u1", run.id).status == "running"


@pytest.mark.asyncio
async def test_registered_dead_owner_recovery_still_waits_for_terminal(store, monkeypatch):
    from blade_agent.server import runner_lifecycle
    from blade_agent.server.runner_business import interrupt_business

    monkeypatch.setattr(runner_lifecycle, "is_primary_worker", lambda: True)
    task = store.create("u1", title="A", prompt="run", cron="*/30 * * * *", script="exit 1", now=_now())
    store.update("u1", task.id, enabled=False, now=_now())
    run = store.create_run(task.id, "u1", session_id="dead-owner", triggered_at=_now())
    ticket = RunTicket(run.session_id, "dead-run")
    engine = FakeEngine()
    with engine.runner.db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,'waiting')"),
                     dict(sid=ticket.session_id, rid=ticket.run_id, owner=f"scheduler:{run.id}"))
    scheduler = SchedulerService(store=store, engine=engine)
    scheduler.stop()
    await scheduler.run()
    assert store.get_run("u1", run.id).status == "running"
    stopped = asyncio.Event()

    async def request_stop(_ticket):
        stopped.set()

    engine.runner.stop = AsyncMock(side_effect=request_stop)
    manager = runner_lifecycle.get_owned_run_settlements(engine.runner)
    manager.retry_seconds = 0
    try:
        assert await runner_lifecycle.interrupt_waited_runs(
            engine.runner.db, None, engine.runner.history_path,
            interrupt_business, settlements=manager,
        ) == 1
        settlement = manager.tasks[ticket]
        await asyncio.wait_for(stopped.wait(), 2)
        assert not settlement.done()
        assert store.get_run("u1", run.id).status == "running"
        _append_terminal(engine.runner, RunTicket(run.session_id, "unrelated"), "completed")
        await scheduler.run()
        assert store.get_run("u1", run.id).status == "running"
        _append_terminal(engine.runner, ticket, "completed")
        assert await asyncio.wait_for(settlement, 2)
        assert store.get_run("u1", run.id).status == "interrupted"
        assert await runner_lifecycle.interrupt_waited_runs(
            engine.runner.db, None, engine.runner.history_path,
            interrupt_business, settlements=manager,
        ) == 0
        await scheduler.run()
        assert len(store.list_runs("u1", task.id)) == 1
        assert engine.created == engine.chats == []
    finally:
        await manager.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("exit_code,timed_out,error,wake", [(0, False, None, False), (1, False, None, True), (0, True, None, True), (None, False, "launch failed", True)], ids=["quiet", "nonzero", "timeout", "launch-error"])
async def test_script_result_decides_wake_and_records_evidence(store, exit_code, timed_out, error, wake):
    engine = FakeEngine()
    engine.provider.execute_command = AsyncMock(
        return_value=SimpleNamespace(output="script facts", exit_code=exit_code, timed_out=timed_out),
        side_effect=RuntimeError(error) if error else None,
    )
    scheduler = SchedulerService(store=store, engine=engine)
    task = store.create("u1", title="检查", script="printf facts", prompt="处理", cron="*/30 * * * *", now=_now())
    await scheduler.tick(_now() + timedelta(minutes=30))
    await scheduler.wait_for_runs()
    run = store.list_runs("u1", task.id)[0]
    assert run.awakened is wake
    assert bool(engine.chats) is wake
    assert (run.session_id is not None) is wake
    assert run.exit_code == exit_code
    if error:
        assert run.script_error == error
    else:
        assert run.script_output == "script facts"
    if timed_out:
        assert run.script_error == "脚本执行超时"
    engine.provider.disconnect.assert_awaited()


@pytest.mark.asyncio
async def test_tick_initializes_before_chat(store, monkeypatch):
    engine = FakeEngine()
    events = []
    engine.run_deferred_solution_init = AsyncMock(side_effect=lambda sid: events.append("init"))
    original_chat = engine.chat

    async def chat(*args, **kwargs):
        events.append("chat")
        return await original_chat(*args, **kwargs)

    engine.chat = chat
    store.create("u1", title="A", prompt="report", cron="*/30 * * * *", script="exit 1", now=_now())
    scheduler = SchedulerService(store=store, engine=engine)
    await scheduler.tick(_now() + timedelta(minutes=30))
    await scheduler.wait_for_runs()
    assert events == ["init", "chat"]


@pytest.mark.asyncio
async def test_session_creation_rollback_does_not_publish_missing_session(store):
    engine = FakeEngine()

    def fail_after_hook(*args, pre_workspace_hook, **kwargs):
        pre_workspace_hook("rolled-back-session", None)
        raise RuntimeError("snapshot copy failed")

    engine.create_session = fail_after_hook
    task = store.create("u1", title="A", prompt="report", cron="*/30 * * * *", script="exit 1", now=_now())
    scheduler = SchedulerService(store=store, engine=engine)
    await scheduler.tick(_now() + timedelta(minutes=30))
    await scheduler.wait_for_runs()
    run = store.list_runs("u1", task.id)[0]
    assert run.status == "failed"
    assert run.session_id is None
    assert engine.chats == []


@pytest.mark.process
@pytest.mark.parametrize("exit_code", [0, 3], ids=["quiet", "wake"])
def test_script_transport_bounds_output_without_changing_exit_code(exit_code):
    import shutil
    import subprocess
    from blade_agent.server.scheduler import SCRIPT_OUTPUT_BYTES, _script_command

    bash = shutil.which("bash")
    if bash is None:
        pytest.skip("Bash is required")
    result = subprocess.run(
        [bash, "-c", _script_command(f"head -c 1048576 /dev/zero; exit {exit_code}")],
        capture_output=True, timeout=5,
    )
    assert result.returncode == exit_code
    assert len(result.stdout) == SCRIPT_OUTPUT_BYTES + 1
    assert result.stderr == b""


@pytest.mark.asyncio
async def test_prompt_schedule_wakes_without_script_and_keeps_execution_settings(store):
    engine = FakeEngine()
    task = store.create("u1", title="日报", prompt="整理日报", cron="*/30 * * * *",
                        model="saved-model", skip_confirmations=True, now=_now())
    scheduler = SchedulerService(store=store, engine=engine)
    await scheduler.tick(_now() + timedelta(minutes=30))
    await scheduler.wait_for_runs()
    engine.provider.execute_command.assert_not_awaited()
    assert engine.created[0]["model"] == "saved-model"
    assert engine.created[0]["skip_confirmations"] is True
    run = store.list_runs("u1", task.id)[0]
    assert run.status == "completed"
    assert run.awakened is True
    assert engine.chats[0]["message"] == "整理日报"


def test_scheduled_chat_failure_keeps_safe_terminal_reason():
    from blade_agent.host.runner_port import RunResult
    from blade_agent.server.scheduler import _chat_result_error

    result = RunResult(
        status="failed",
        finish_reason="llm_error",
        error="模型服务请求超时，请稍后重试。",
        output="Bearer secret",
    )
    summary = _chat_result_error(result)
    assert "模型服务请求超时" in summary
    assert "secret" not in summary

    summary = _chat_result_error(result.model_copy(update={"error": "Cookie: session=private"}))
    assert "private" not in summary
    assert "llm_error" in summary
