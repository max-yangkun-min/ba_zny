"""Only isolated DB/workspace; new lifecycle units are never started by app."""
from __future__ import annotations

import asyncio
import json
import os
import threading
import uuid
from types import SimpleNamespace

import pytest
import sqlalchemy as sa

from blade_agent.host import worker_roles
from blade_agent.host.memory.service import MemoryService
from blade_agent.server import runner_lifecycle as lifecycle


@pytest.fixture(params=["sqlite", "postgres"], ids=["sqlite", "pg"])
def lifecycle_db(request, tmp_path):
    if request.param == "postgres":
        url = os.environ.get("BLADE_AGENT_TEST_PG_URL", "")
        if not url:
            pytest.skip("BLADE_AGENT_TEST_PG_URL is not set")
        schema = "p9r4_" + uuid.uuid4().hex
        admin = sa.create_engine(url)
        with admin.begin() as conn:
            conn.execute(sa.text(f"CREATE SCHEMA {schema}"))
        db = sa.create_engine(url, connect_args={"options": f"-csearch_path={schema}"})
    else:
        db = sa.create_engine(f"sqlite:///{tmp_path / 'lifecycle.db'}")
    with db.begin() as conn:
        conn.execute(sa.text("CREATE TABLE session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
        conn.execute(sa.text("CREATE TABLE business(id TEXT PRIMARY KEY,state TEXT)"))
    yield db
    db.dispose()
    if request.param == "postgres":
        with admin.begin() as conn:
            conn.execute(sa.text(f"DROP SCHEMA {schema} CASCADE"))
        admin.dispose()


@pytest.mark.asyncio
async def test_noninteractive_downtime_completion_is_interrupted_not_successful(lifecycle_db, tmp_path, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        for rid in ("ended", "active", "rejected"):
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:rid,'waiting')"), {"sid": rid, "rid": rid})
            conn.execute(sa.text("INSERT INTO business VALUES(:rid,'running')"), {"rid": rid})
    for rid in ("ended", "active", "rejected"):
        records = [{"kind": "run_start", "run_id": rid}]
        if rid == "ended":
            records.append({"kind": "run_end", "run_id": rid, "status": "completed", "finish_reason": "stop"})
        if rid == "rejected":
            records = [{"kind": "run_rejected", "run_id": rid, "reason": "busy"}]
        (tmp_path / rid).write_text("".join(json.dumps(record) + "\n" for record in records))
    stops, stopped = [], asyncio.Event()
    async def stop(ticket):
        stops.append(ticket.run_id)
        stopped.set()
    adapter = SimpleNamespace(db=lifecycle_db, history_path=lambda sid: tmp_path / sid, stop=stop)
    manager = lifecycle.get_owned_run_settlements(adapter)
    manager.retry_seconds = 0
    manager.shutdown_seconds = 0
    event_thread = threading.get_ident()
    def interrupt(conn, owner, ticket):
        assert threading.get_ident() != event_thread
        conn.execute(sa.text("UPDATE business SET state='interrupted' WHERE id=:id"), {"id": owner})
    try:
        assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, adapter.history_path, interrupt, settlements=manager) == 3
        tasks = dict(manager.tasks)
        await asyncio.wait_for(stopped.wait(), 2)
        assert await asyncio.wait_for(tasks[lifecycle.RunTicket("ended", "ended")], 2)
        assert await asyncio.wait_for(tasks[lifecycle.RunTicket("rejected", "rejected")], 2)
        assert stops == ["active"]
        with lifecycle_db.connect() as conn:
            assert conn.execute(sa.text("SELECT state FROM business WHERE id='active'")).scalar_one() == "running"
            assert conn.execute(sa.text("SELECT state FROM session_run_waiters WHERE run_id='active'")).scalar_one() == "interrupted"
        assert not await lifecycle.settle_waited_run(lifecycle_db, lifecycle.RunTicket("active", "active"),
                                                    lambda *args: pytest.fail("stale owner settled"))
        assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, adapter.history_path, interrupt, settlements=manager) == 0
        with (tmp_path / "active").open("a") as stream:
            stream.write('{"kind":"run_end","run_id":"active","status":"completed","finish_reason":"stop"}\n')
        assert await asyncio.wait_for(tasks[lifecycle.RunTicket("active", "active")], 2)
        with lifecycle_db.connect() as conn:
            assert conn.execute(sa.text("SELECT state FROM business")).scalars().all() == ["interrupted"] * 3
            assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalars().all() == ["settled"] * 3
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_business_and_recovery_marker_rollback_together(lifecycle_db, tmp_path, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','r','board','waiting')"))
        conn.execute(sa.text("INSERT INTO business VALUES('board','running')"))
    (tmp_path / "s").write_text('{"kind":"run_end","run_id":"r","status":"completed","finish_reason":"stop"}\n')
    attempted = asyncio.Event()
    loop = asyncio.get_running_loop()
    def failing(conn, owner, ticket):
        conn.execute(sa.text("UPDATE business SET state='interrupted'"))
        loop.call_soon_threadsafe(attempted.set)
        raise RuntimeError("crash")
    async def stop(ticket):
        pytest.fail("already terminal")
    manager = lifecycle.OwnedRunSettlements(SimpleNamespace(db=lifecycle_db, history_path=lambda sid: tmp_path / sid, stop=stop))
    manager.retry_seconds = 3600
    manager.shutdown_seconds = 0
    try:
        assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, manager.adapter.history_path, failing, settlements=manager) == 1
        await asyncio.wait_for(attempted.wait(), 2)
        # The write is rolled back before another connection can inspect it.
        def inspect():
            with lifecycle_db.begin() as conn:
                if lifecycle_db.dialect.name == "sqlite":
                    conn.exec_driver_sql("BEGIN IMMEDIATE")
                return (conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one(),
                        conn.execute(sa.text("SELECT state FROM business")).scalar_one())
        assert await asyncio.to_thread(inspect) == ("interrupted", "running")
    finally:
        await manager.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("lifecycle_db", ["sqlite"], indirect=True)
@pytest.mark.parametrize("expected_state", ["waiting", "interrupted"])
async def test_sqlite_live_and_recovery_settlements_share_write_lock(lifecycle_db, monkeypatch, expected_state):
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','r','board',:state)"), {"state": expected_state})
        conn.execute(sa.text("INSERT INTO business VALUES('board','running')"))
    entered, release = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()
    def claim_business(conn, owner, ticket):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(5)
        conn.execute(sa.text("UPDATE business SET state='completed'"))
    ticket = lifecycle.RunTicket("s", "r")
    competing = sa.create_engine(str(lifecycle_db.url), connect_args={"timeout": 0.05})
    pending = asyncio.create_task(lifecycle.settle_waited_run(lifecycle_db, ticket, claim_business, expected_state=expected_state))
    unexpected = []
    try:
        await asyncio.wait_for(entered.wait(), 2)
        with pytest.raises(sa.exc.OperationalError, match="locked"):
            await lifecycle.settle_waited_run(competing, ticket, lambda *args: unexpected.append(True), expected_state=expected_state)
    finally:
        release.set()
        assert await pending
        competing.dispose()
    assert not await lifecycle.settle_waited_run(lifecycle_db, ticket, lambda *args: unexpected.append(True), expected_state=expected_state)
    assert not unexpected
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM business")).scalar_one() == "completed"
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == "settled"


@pytest.mark.asyncio
async def test_daemon_preparation_and_io_leave_event_loop(tmp_path, monkeypatch):
    event_thread = threading.get_ident()
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: True)
    monkeypatch.setattr(lifecycle, "is_daemon_worker", lambda: False)
    with pytest.raises(RuntimeError, match="daemon"):
        await lifecycle.run_daemon_unit(lambda: None)
    monkeypatch.setattr(lifecycle, "is_daemon_worker", lambda: True)
    calls = []
    def prepare():
        assert threading.get_ident() != event_thread
        calls.append("schema")
    monkeypatch.setattr(lifecycle, "prepare_once", lambda **kwargs: kwargs["prepare"]())
    await lifecycle.prepare_runner_schema(tmp_path, prepare)
    assert calls == ["schema"]


@pytest.fixture
def preparation_clock(monkeypatch):
    """Advance only the real prepare_once poll clock, never asyncio's clock."""
    clock = SimpleNamespace(elapsed=0.0, polls=0, on_poll=lambda: None)
    def sleep(seconds):
        clock.elapsed = round(clock.elapsed + seconds, 5)
        clock.polls += 1
        assert clock.polls <= 102
        clock.on_poll()
    monkeypatch.setattr(worker_roles, "time", SimpleNamespace(
        monotonic=lambda: clock.elapsed, time=lambda: 123.0, sleep=sleep,
    ))
    return clock


@pytest.mark.asyncio
async def test_schema_timeout_prepares_on_http_worker(tmp_path, monkeypatch, preparation_clock, caplog):
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "0")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon")
    event_thread = threading.get_ident()
    calls = []
    def prepare():
        assert threading.get_ident() != event_thread
        calls.append("schema")
    await lifecycle.prepare_runner_schema(tmp_path, prepare)
    assert calls == ["schema"]
    assert preparation_clock.elapsed == pytest.approx(worker_roles.DEFAULT_WAIT_SECONDS)
    assert preparation_clock.polls > 0
    assert "preparing it in this worker instead" in caplog.text
    # A fallback must not impersonate the daemon's published marker.
    assert not (tmp_path / ".blade" / "ready-runner-event-schema-v1.json").exists()
    with pytest.raises(RuntimeError, match="daemon"):
        await lifecycle.run_daemon_unit(lambda: pytest.fail("HTTP ran global maintenance"))


@pytest.mark.asyncio
async def test_schema_timeout_preserves_preparation_error(tmp_path, monkeypatch, preparation_clock):
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "0")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon")
    failure = OSError("schema database unavailable")
    calls = []
    def prepare():
        calls.append("schema")
        raise failure
    with pytest.raises(OSError, match="schema database unavailable") as caught:
        await lifecycle.prepare_runner_schema(tmp_path, prepare)
    assert caught.value is failure
    assert calls == ["schema"]
    assert not (tmp_path / ".blade" / "ready-runner-event-schema-v1.json").exists()


@pytest.mark.asyncio
async def test_schema_waits_for_daemon_marker_without_local_prepare(tmp_path, monkeypatch, preparation_clock):
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "0")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon")
    calls = []
    def daemon_prepares():
        # The peer finishes during the first poll; use the actual daemon helper
        # to publish its marker rather than hand-writing a fake ready file.
        monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
        try:
            worker_roles.prepare_once(workspace_root=tmp_path, key="runner-event-schema-v1",
                                      prepare=lambda: calls.append("daemon"))
        finally:
            monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "0")
    preparation_clock.on_poll = daemon_prepares
    await lifecycle.prepare_runner_schema(tmp_path, lambda: calls.append("http"))
    await lifecycle.prepare_runner_schema(tmp_path, lambda: calls.append("http-restart"))
    assert calls == ["daemon"]
    assert preparation_clock.polls == 1
    marker = json.loads((tmp_path / ".blade" / "ready-runner-event-schema-v1.json").read_text())
    assert marker["key"] == "runner-event-schema-v1"


@pytest.mark.asyncio
@pytest.mark.parametrize("daemon", [True, False], ids=["daemon", "http-timeout"])
async def test_lifecycle_schema_preparation_keeps_recovery_owned_by_daemon(
    tmp_path, monkeypatch, preparation_clock, daemon,
):
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1" if daemon else "0")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon")
    calls, ready_polls = [], []
    def request_sync(operation):
        calls.append(operation)
    async def request(operation, **kwargs):
        calls.append(operation)
        # Go is available before recovery is ready. The HTTP worker must
        # still wait after preparing schema, without taking over activation.
        return {"ready": calls.count("maintenance/status") >= 3}
    async def sleep(seconds):
        ready_polls.append(seconds)
    async def interrupt(*args, **kwargs):
        calls.append("interrupt")
    monkeypatch.setattr(lifecycle.asyncio, "sleep", sleep)
    monkeypatch.setattr(lifecycle, "interrupt_waited_runs", interrupt)
    owner = lifecycle.RunnerLifecycle(SimpleNamespace(
        client=SimpleNamespace(request=request, request_sync=request_sync),
        engine=SimpleNamespace(session_manager=SimpleNamespace(workspace=tmp_path)),
        db=None, redis=None, history_path=None,
    ))
    await owner.prepare()
    assert calls[:2] == ["maintenance/status", "maintenance/prepare" if daemon else "maintenance/prepare-schema"]
    assert calls[2:] == (["interrupt", "maintenance/reconcile", "maintenance/recover-answers", "maintenance/activate"]
                         if daemon else ["maintenance/status", "maintenance/status"])
    assert ready_polls == ([] if daemon else [0.1])
    assert preparation_clock.polls == (0 if daemon else 100)


@pytest.mark.asyncio
async def test_schema_timeout_peer_can_arrive_after_daemon_activation(
    tmp_path, monkeypatch, preparation_clock,
):
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "0")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon")
    loop = asyncio.get_running_loop()
    peer_waiting, send_peer = asyncio.Event(), threading.Event()
    ready = False
    operations = []
    def request_sync(operation):
        nonlocal ready
        operations.append(operation)
        loop.call_soon_threadsafe(peer_waiting.set)
        assert send_peer.wait(3)
        if operation == "maintenance/prepare":
            ready = False
        else:
            assert operation == "maintenance/prepare-schema"
    async def request(operation, **kwargs):
        assert operation == "maintenance/status"
        if operations:
            assert ready, "late HTTP preparation reset daemon recovery readiness"
        return {"ready": ready}
    owner = lifecycle.RunnerLifecycle(SimpleNamespace(
        client=SimpleNamespace(request=request, request_sync=request_sync),
        engine=SimpleNamespace(session_manager=SimpleNamespace(workspace=tmp_path)),
    ))
    peer = asyncio.create_task(owner.prepare())
    try:
        await asyncio.wait_for(peer_waiting.wait(), 3)
        assert preparation_clock.elapsed == worker_roles.DEFAULT_WAIT_SECONDS
        # The slow daemon completes after the peer has timed out and chosen
        # its fallback, but before that fallback reaches the Go handler.
        with monkeypatch.context() as daemon:
            daemon.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
            await lifecycle.prepare_runner_schema(tmp_path, lambda: None)
        assert (tmp_path / ".blade" / "ready-runner-event-schema-v1.json").exists()
        ready = True  # daemon recovery/Activate finished
    finally:
        send_peer.set()
        await asyncio.wait_for(peer, 3)
    assert ready
    assert operations == ["maintenance/prepare-schema"]


@pytest.mark.asyncio
async def test_waiter_registered_before_r3_delivery(lifecycle_db, tmp_path):
    from blade_agent.server import service_auth
    service_auth.configure(tmp_path)
    async def deliver(*args):
        def check():
            with lifecycle_db.connect() as conn:
                assert conn.execute(sa.text("SELECT owner FROM session_run_waiters")).scalar_one() == "board"
        await asyncio.to_thread(check)
        return "1-0"
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u"))
    ticket = await lifecycle.submit_waited_run(lifecycle_db, engine, SimpleNamespace(eval=deliver), session_id="s", user_id="u",
        owner="board", input=lifecycle.ChatInput(headless=False), run_id="r")
    assert ticket.run_id == "r"


@pytest.mark.asyncio
async def test_settled_marker_survives_late_consumption_and_late_result_is_rejected(lifecycle_db, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','live','board','waiting'),('s','dead','board','interrupted')"))
    calls = []
    def settle(conn, owner, ticket):
        calls.append(ticket.run_id)
    assert await lifecycle.settle_waited_run(lifecycle_db, lifecycle.RunTicket("s", "live"), settle)
    assert not await lifecycle.settle_waited_run(lifecycle_db, lifecycle.RunTicket("s", "live"), settle)
    assert not await lifecycle.settle_waited_run(lifecycle_db, lifecycle.RunTicket("s", "dead"), settle)
    assert calls == ["live"]
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters WHERE run_id='live'")).scalar_one() == "settled"


@pytest.mark.asyncio
async def test_vector_progress_survives_failure_and_repeated_drain(lifecycle_db, monkeypatch):
    from blade_agent.server.runner_finalization import drain_memory_indexes
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("CREATE TABLE session_memory_index_pending(memory_id BIGINT PRIMARY KEY,payload TEXT)"))
        conn.execute(sa.text("CREATE TABLE memories(id BIGINT PRIMARY KEY,mem0_id TEXT,disabled BOOLEAN)"))
        conn.execute(sa.text("INSERT INTO memories VALUES(1,NULL,FALSE)"))
        conn.execute(sa.text("INSERT INTO session_memory_index_pending VALUES(1,:payload)"), {"payload": json.dumps({"type": "experience", "content": "经验", "source_session": "s", "user_id": "u", "scope": "user", "owner": "u"})})
    calls = []
    event_thread = threading.get_ident()
    class Service:
        def index_memory(self, **kwargs):
            assert threading.get_ident() != event_thread
            calls.append(kwargs["content"])
            if len(calls) == 1:
                raise RuntimeError("index unavailable")
            return "vector-1"
    with pytest.raises(RuntimeError, match="unavailable"):
        await drain_memory_indexes(lifecycle_db, Service())
    assert await drain_memory_indexes(lifecycle_db, Service()) == 1
    assert await drain_memory_indexes(lifecycle_db, Service()) == 0
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT mem0_id FROM memories")).scalar_one() == "vector-1"
        assert conn.execute(sa.text("SELECT COUNT(*) FROM memories")).scalar_one() == 1


@pytest.mark.process
def test_prepare_once_across_daemon_and_http_processes(tmp_path):
    import subprocess
    import sys
    script = """
import asyncio
from pathlib import Path
import sys
from blade_agent.server.runner_lifecycle import prepare_runner_schema
root = Path(sys.argv[1])
def prepare():
    with (root / 'schema-calls').open('a') as stream:
        stream.write('prepared\\n')
asyncio.run(prepare_runner_schema(root, prepare))
"""
    env = dict(os.environ, BLADE_AGENT_IS_DAEMON_WORKER="1", BLADE_AGENT_DAEMON_WORKER_URL="http://daemon")
    subprocess.run([sys.executable, "-c", script, str(tmp_path)], env=env, check=True, timeout=15)
    env["BLADE_AGENT_IS_DAEMON_WORKER"] = "0"
    subprocess.run([sys.executable, "-c", script, str(tmp_path)], env=env, check=True, timeout=15)
    assert (tmp_path / "schema-calls").read_text().splitlines() == ["prepared"]


class FinalizationVectorClient(MemoryService):
    """Real mem0 semantics: deleting an absent ID raises, get returns None."""
    def __init__(self):
        self.vectors = {"old": "old content"}
        self.add_calls = 0
        self.delete_calls = []
        self.failure = ""
        self.event_thread = threading.get_ident()
        self._client = self

    def _add_to_mem0(self, **kwargs):
        assert threading.get_ident() != self.event_thread
        self.add_calls += 1
        key = f"new-{self.add_calls}"
        self.vectors[key] = kwargs["content"]
        return key

    def get(self, memory_id):
        assert threading.get_ident() != self.event_thread
        if self.failure == "get-error":
            raise ValueError("vector lookup failed")
        return self.vectors.get(memory_id)

    def delete(self, memory_id):
        assert threading.get_ident() != self.event_thread
        self.delete_calls.append(memory_id)
        if self.failure == "before-delete":
            raise RuntimeError("vector delete unavailable")
        if memory_id not in self.vectors:
            raise ValueError(f"Memory with id {memory_id} not found")
        del self.vectors[memory_id]
        if self.failure == "after-delete":
            raise RuntimeError("vector response lost after deletion")


def prepare_replacement_index(db):
    with db.begin() as conn:
        if db.dialect.name == "sqlite":
            conn.execute(sa.text("PRAGMA foreign_keys=ON"))
        conn.execute(sa.text("CREATE TABLE session_memory_index_pending(memory_id BIGINT PRIMARY KEY,payload TEXT NOT NULL)"))
        conn.execute(sa.text("CREATE TABLE memories(id BIGINT PRIMARY KEY,mem0_id TEXT,disabled BOOLEAN)"))
        # Go has already committed replacement and its index work atomically.
        conn.execute(sa.text("INSERT INTO memories VALUES(1,'old',TRUE),(2,NULL,FALSE)"))
        conn.execute(sa.text("CREATE TABLE commit_parent(id BIGINT PRIMARY KEY)"))
        conn.execute(sa.text("CREATE TABLE commit_child(parent_id BIGINT REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED)"))
        op = {"action": "replace", "target_memory_id": 1, "type": "experience", "content": "new content",
              "source_session": "s", "user_id": "u", "scope": "user", "owner": "u"}
        conn.execute(sa.text("INSERT INTO session_memory_index_pending VALUES(2,:payload)"), {"payload": json.dumps(op)})


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["index-commit", "cleanup-commit", "get-error", "before-delete", "after-delete"])
async def test_vector_replacement_commit_and_delete_failures_are_retryable(lifecycle_db, monkeypatch, failure):
    from blade_agent.server.runner_finalization import drain_memory_indexes
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    prepare_replacement_index(lifecycle_db)
    service = FinalizationVectorClient()
    service.failure = failure
    armed = failure.endswith("commit")

    def fail_commit(conn, cursor, statement, parameters, context, executemany):
        nonlocal armed
        target = "UPDATE memories SET mem0_id" if failure == "index-commit" else "DELETE FROM session_memory_index_pending"
        if armed and target in statement:
            armed = False
            # Both DBs reject this at the actual driver COMMIT, after all SQL
            # statements and external calls in that transaction have completed.
            conn.execute(sa.text("INSERT INTO commit_child VALUES(404)"))
    sa.event.listen(lifecycle_db, "after_cursor_execute", fail_commit)
    try:
        error = sa.exc.IntegrityError if failure.endswith("commit") else ValueError if failure == "get-error" else RuntimeError
        with pytest.raises(error):
            await drain_memory_indexes(lifecycle_db, service)
    finally:
        sa.event.remove(lifecycle_db, "after_cursor_execute", fail_commit)
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT COUNT(*) FROM session_memory_index_pending")).scalar_one() == 1
        actual_id = conn.execute(sa.text("SELECT mem0_id FROM memories WHERE id=2")).scalar_one()
        assert actual_id == (None if failure == "index-commit" else "new-1")
    assert ("old" in service.vectors) is (failure in {"index-commit", "get-error", "before-delete"})
    if failure == "index-commit":
        assert service.delete_calls == []
    service.failure = ""
    assert await drain_memory_indexes(lifecycle_db, service) == 1
    assert await drain_memory_indexes(lifecycle_db, service) == 0
    assert "old" not in service.vectors
    assert service.add_calls == (2 if failure == "index-commit" else 1)
    # A successful deletion followed by a failed SQL commit/response must not
    # become a permanent retry on mem0's missing-ID error.
    assert len(service.delete_calls) == (2 if failure == "before-delete" else 1)
    with lifecycle_db.connect() as conn:
        actual_id = conn.execute(sa.text("SELECT mem0_id FROM memories WHERE id=2")).scalar_one()
        assert actual_id in service.vectors
        assert conn.execute(sa.text("SELECT COUNT(*) FROM commit_child")).scalar_one() == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("new_state", ["disabled", "deleted"])
async def test_vector_cleanup_survives_removed_canonical_rows(lifecycle_db, monkeypatch, new_state):
    from blade_agent.server.runner_finalization import drain_memory_indexes
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    prepare_replacement_index(lifecycle_db)
    service = FinalizationVectorClient()
    service.failure = "before-delete"
    with pytest.raises(RuntimeError, match="unavailable"):
        await drain_memory_indexes(lifecycle_db, service)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("DELETE FROM memories WHERE id=1"))
        conn.execute(sa.text("UPDATE memories SET disabled=TRUE WHERE id=2" if new_state == "disabled" else "DELETE FROM memories WHERE id=2"))
    service.failure = ""
    assert await drain_memory_indexes(lifecycle_db, service) == 1
    assert "old" not in service.vectors
    assert service.add_calls == 1


def test_mem0_public_get_and_delete_missing_id_contract(tmp_path, monkeypatch):
    # Exercise installed mem0 methods rather than assuming delete is idempotent.
    # Only vector IO is fake; no model, network, or real user collection is used.
    monkeypatch.setenv("MEM0_DIR", str(tmp_path / "mem0"))
    monkeypatch.setenv("MEM0_TELEMETRY", "false")
    from mem0 import Memory
    from mem0.memory import main
    monkeypatch.setattr(main, "capture_event", lambda *args, **kwargs: None)
    rows = {"old": SimpleNamespace(id="old", payload={"data": "old content"})}
    client = Memory.__new__(Memory)
    client.vector_store = SimpleNamespace(get=lambda vector_id: rows.get(vector_id),
                                         delete=lambda vector_id: rows.pop(vector_id))
    client.db = SimpleNamespace(add_history=lambda *args, **kwargs: None)
    client._remove_memory_from_entity_store = lambda *args: None
    assert client.get("old")["memory"] == "old content"
    client.delete("old")
    assert client.get("old") is None
    with pytest.raises(ValueError, match="not found"):
        client.delete("old")
    def unavailable(vector_id):
        raise OSError("vector store unavailable")
    client.vector_store.get = unavailable
    with pytest.raises(OSError, match="unavailable"):
        client.get("old")


@pytest.mark.asyncio
@pytest.mark.parametrize("new_state", ["indexed", "disabled", "deleted", "replaced-again"])
async def test_vector_replacement_queue_does_not_recreate_inactive_rows(lifecycle_db, monkeypatch, new_state):
    from blade_agent.server.runner_finalization import drain_memory_indexes
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    prepare_replacement_index(lifecycle_db)
    service = FinalizationVectorClient()
    with lifecycle_db.begin() as conn:
        if new_state == "indexed":
            conn.execute(sa.text("UPDATE memories SET mem0_id='existing-new' WHERE id=2"))
            service.vectors["existing-new"] = "already indexed"
        elif new_state == "deleted":
            conn.execute(sa.text("DELETE FROM memories WHERE id=2"))
        else:
            conn.execute(sa.text("UPDATE memories SET disabled=TRUE WHERE id=2"))
        if new_state == "replaced-again":
            conn.execute(sa.text("INSERT INTO memories VALUES(3,NULL,FALSE)"))
            op = json.loads(conn.execute(sa.text("SELECT payload FROM session_memory_index_pending WHERE memory_id=2")).scalar_one())
            op["target_memory_id"] = 2
            conn.execute(sa.text("INSERT INTO session_memory_index_pending VALUES(3,:payload)"), {"payload": json.dumps(op)})
    assert await drain_memory_indexes(lifecycle_db, service) == (2 if new_state == "replaced-again" else 1)
    assert await drain_memory_indexes(lifecycle_db, service) == 0
    assert service.add_calls == (1 if new_state == "replaced-again" else 0)
    assert service.delete_calls == ["old"]


@pytest.mark.asyncio
async def test_vector_replacement_cleanup_keeps_evicted_target(lifecycle_db, monkeypatch):
    from blade_agent.server.runner_finalization import drain_memory_indexes
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    prepare_replacement_index(lifecycle_db)
    # MemoryStore.add evicts before supersede. Go captures the old vector in
    # the same insert/eviction transaction, so cleanup survives that deletion.
    with lifecycle_db.begin() as conn:
        payload = json.loads(conn.execute(sa.text("SELECT payload FROM session_memory_index_pending WHERE memory_id=2")).scalar_one())
        payload["target_mem0_id"] = "old"
        conn.execute(sa.text("UPDATE session_memory_index_pending SET payload=:payload WHERE memory_id=2"), {"payload": json.dumps(payload)})
        conn.execute(sa.text("DELETE FROM memories WHERE id=1"))
    service = FinalizationVectorClient()
    service.failure = "before-delete"
    with pytest.raises(RuntimeError, match="unavailable"):
        await drain_memory_indexes(lifecycle_db, service)
    service.failure = ""
    assert await drain_memory_indexes(lifecycle_db, service) == 1
    assert await drain_memory_indexes(lifecycle_db, service) == 0
    assert "old" not in service.vectors
    assert service.add_calls == 1
    assert service.delete_calls == ["old", "old"]


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["add", "replace", "cleanup"])
async def test_lexical_index_drain_retries_without_external_index(tmp_path, monkeypatch, operation):
    from blade_agent.host.memory import LexicalMemoryService, MemoryStore
    from blade_agent.server.runner_finalization import drain_memory_indexes

    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    path = tmp_path / "memory.db"
    store = MemoryStore(path)
    service = LexicalMemoryService(store=store)
    assert not hasattr(service, "_client")
    op = {"type": "experience", "content": "PRD 先写业务背景", "source_session": "s",
          "user_id": "u", "scope": "user", "owner": "u", "topic": "PRD"}
    if operation == "replace":
        old_id = service.add_memory(**{**op, "content": "PRD 旧偏好"})
        memory_id = service.replace_memory(target_memory_id=old_id, **op)
        op["target_memory_id"] = old_id
    else:
        memory_id = service.add_memory(**op)
    if operation == "cleanup":
        op = {"delete_mem0_id": "old-vector"}
    db = sa.create_engine(f"sqlite:///{path}")
    with db.begin() as conn:
        conn.execute(sa.text("PRAGMA foreign_keys=ON"))
        conn.execute(sa.text("CREATE TABLE session_memory_index_pending(memory_id BIGINT PRIMARY KEY,payload TEXT NOT NULL)"))
        conn.execute(sa.text("INSERT INTO session_memory_index_pending VALUES(:id,:payload)"),
                     {"id": memory_id, "payload": json.dumps(op)})
        conn.execute(sa.text("CREATE TABLE commit_parent(id BIGINT PRIMARY KEY)"))
        conn.execute(sa.text("CREATE TABLE commit_child(parent_id BIGINT REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED)"))
    event_thread = threading.get_ident()
    armed = True

    def fail_commit(conn, cursor, statement, parameters, context, executemany):
        nonlocal armed
        # Prove queue SQL runs off-loop, including rollback and retry.
        assert threading.get_ident() != event_thread
        if armed and "DELETE FROM session_memory_index_pending" in statement:
            armed = False
            conn.execute(sa.text("INSERT INTO commit_child VALUES(404)"))

    sa.event.listen(db, "after_cursor_execute", fail_commit)
    try:
        with pytest.raises(sa.exc.IntegrityError):
            await drain_memory_indexes(db, service)
        assert await drain_memory_indexes(db, service) == 1
        assert await drain_memory_indexes(db, service) == 0
    finally:
        sa.event.remove(db, "after_cursor_execute", fail_commit)
    with db.connect() as conn:
        assert conn.execute(sa.text("SELECT COUNT(*) FROM session_memory_index_pending")).scalar_one() == 0
        assert conn.execute(sa.text("SELECT COUNT(*) FROM memories")).scalar_one() == (2 if operation == "replace" else 1)
        assert conn.execute(sa.text("SELECT mem0_id FROM memories WHERE id=:id"), {"id": memory_id}).scalar_one() is None
    results = await asyncio.to_thread(service.search_memory, query="PRD 业务背景", user_id="u", scope="user", owner="u")
    assert [row["memory_id"] for row in results] == [memory_id]
    db.dispose()


@pytest.mark.asyncio
async def test_vector_index_without_id_keeps_pending_work(lifecycle_db, monkeypatch):
    from blade_agent.host.memory.service import MemoryServiceError
    from blade_agent.server.runner_finalization import drain_memory_indexes

    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    prepare_replacement_index(lifecycle_db)
    event_thread = threading.get_ident()

    def add(*args, **kwargs):
        assert threading.get_ident() != event_thread
        return {"results": []}

    service = MemoryService(store=None, client=SimpleNamespace(add=add))
    with pytest.raises(MemoryServiceError, match="did not return an ID"):
        await drain_memory_indexes(lifecycle_db, service)
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT COUNT(*) FROM session_memory_index_pending")).scalar_one() == 1
        assert conn.execute(sa.text("SELECT mem0_id FROM memories WHERE id=2")).scalar_one() is None
