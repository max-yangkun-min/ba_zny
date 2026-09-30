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
async def test_noninteractive_downtime_completion_is_interrupted_not_settled(lifecycle_db, tmp_path, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        for rid in ("ended", "active", "rejected"):
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:rid,'waiting')"), {"sid": rid, "rid": rid})
            conn.execute(sa.text("INSERT INTO business VALUES(:rid,'running')"), {"rid": rid})
    for rid in ("ended", "active", "rejected"):
        records = [{"kind": "run_start", "run_id": rid}]
        if rid == "ended":
            records.append({"kind": "run_end", "run_id": rid, "status": "completed"})
        if rid == "rejected":
            records = [{"kind": "run_rejected", "run_id": rid, "reason": "busy"}]
        (tmp_path / rid).write_text("".join(json.dumps(record) + "\n" for record in records))
    stops = []
    async def stop(transport, ticket):
        stops.append(ticket.run_id)
    monkeypatch.setattr(lifecycle, "stop_run", stop)
    event_thread = threading.get_ident()
    def interrupt(conn, owner, ticket):
        assert threading.get_ident() != event_thread
        conn.execute(sa.text("UPDATE business SET state='interrupted' WHERE id=:id"), {"id": owner})
    assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, lambda sid: tmp_path / sid, interrupt) == 3
    assert stops == ["active"]
    assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, lambda sid: tmp_path / sid, interrupt) == 0
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM business")).scalars().all() == ["interrupted", "interrupted", "interrupted"]


@pytest.mark.asyncio
async def test_business_and_interrupt_marker_rollback_together(lifecycle_db, tmp_path, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','r','board','waiting')"))
        conn.execute(sa.text("INSERT INTO business VALUES('board','running')"))
    def failing(conn, owner, ticket):
        conn.execute(sa.text("UPDATE business SET state='interrupted'"))
        raise RuntimeError("crash")
    with pytest.raises(RuntimeError, match="crash"):
        await lifecycle.interrupt_waited_runs(lifecycle_db, None, lambda sid: tmp_path / sid, failing)
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == "waiting"
        assert conn.execute(sa.text("SELECT state FROM business")).scalar_one() == "running"


@pytest.mark.asyncio
@pytest.mark.parametrize("lifecycle_db", ["sqlite"], indirect=True)
@pytest.mark.parametrize("first", ["settle", "interrupt"])
async def test_sqlite_settlement_and_restart_interruption_share_write_lock(
    lifecycle_db, tmp_path, monkeypatch, first,
):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','r','board','waiting')"))
        conn.execute(sa.text("INSERT INTO business VALUES('board','running')"))
    history = tmp_path / "history"
    history.write_text('{"kind":"run_end","run_id":"r","status":"completed"}\n')
    entered, release = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()
    state = "completed" if first == "settle" else "interrupted"

    def claim_business(conn, owner, ticket):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(5)
        conn.execute(sa.text("UPDATE business SET state=:state"), {"state": state})

    async def run(action, db, callback):
        if action == "settle":
            return await lifecycle.settle_waited_run(db, lifecycle.RunTicket("s", "r"), callback)
        return await lifecycle.interrupt_waited_runs(db, None, lambda sid: history, callback)

    # A second connection must fail at lock acquisition before reading waiting.
    # This exercises the real SQLite busy timeout without scheduling sleeps.
    competing = sa.create_engine(str(lifecycle_db.url), connect_args={"timeout": 0.05})
    pending = asyncio.create_task(run(first, lifecycle_db, claim_business))
    other = "interrupt" if first == "settle" else "settle"
    unexpected = []
    try:
        await asyncio.wait_for(entered.wait(), 2)
        with pytest.raises(sa.exc.OperationalError, match="locked"):
            await run(other, competing, lambda *args: unexpected.append(True))
    finally:
        release.set()
        await pending
        competing.dispose()
    assert not unexpected
    assert not await run(other, lifecycle_db, lambda *args: unexpected.append(True))
    assert not unexpected
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM business")).scalar_one() == state
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == (
            "settled" if first == "settle" else "interrupted"
        )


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


@pytest.mark.asyncio
async def test_schema_timeout_does_not_prepare_on_http_worker(tmp_path, monkeypatch):
    from functools import partial
    from blade_agent.host.worker_roles import prepare_once
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "0")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon")
    # Exercise the real timeout callback without sleeping or changing the
    # general prepare_once fallback used for other shared resources.
    monkeypatch.setattr(lifecycle, "prepare_once", partial(prepare_once, wait_seconds=0))
    calls = []
    with pytest.raises(RuntimeError, match="daemon"):
        await lifecycle.prepare_runner_schema(tmp_path, lambda: calls.append("schema"))
    assert calls == []
    assert not (tmp_path / ".blade" / "ready-runner-event-schema-v1.json").exists()


@pytest.mark.asyncio
async def test_waiter_registered_before_r3_delivery(lifecycle_db, monkeypatch):
    async def submit(engine, transport, **kwargs):
        def check():
            with lifecycle_db.connect() as conn:
                assert conn.execute(sa.text("SELECT owner FROM session_run_waiters")).scalar_one() == "board"
        await asyncio.to_thread(check)
        return lifecycle.RunTicket(kwargs["session_id"], kwargs["run_id"])
    monkeypatch.setattr(lifecycle, "submit_run", submit)
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u"))
    ticket = await lifecycle.submit_waited_run(lifecycle_db, engine, None, session_id="s", user_id="u",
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
        def _add_to_mem0(self, **kwargs):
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


class FinalizationVectorClient:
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
