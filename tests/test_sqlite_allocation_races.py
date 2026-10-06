"""Independent SQLite connections and workers exercise allocation ownership."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import multiprocessing
from pathlib import Path
import threading

import pytest
import sqlalchemy as sa

from blade_agent.server.auth import UserDB
from blade_agent.services.sandbox_port_pool import SandboxPortPool


def _allocate_worker(path, barrier, results, user_id, offset):
    from blade_agent.services import sandbox_port_pool

    sandbox_port_pool._can_bind_port = lambda *_: True
    pool = SandboxPortPool(Path(path), host_port_start=21000, host_port_end=21029)
    original = pool._free_candidates
    first_selection = True

    def synchronized_candidates(session):
        nonlocal first_selection
        candidates = original(session)
        if first_selection:
            first_selection = False
            barrier.wait(timeout=15)
            return [port for port in candidates if port >= 21000 + offset]
        return candidates

    pool._free_candidates = synchronized_candidates
    results.put((user_id, [binding.host_port for binding in pool.ensure_user_block(user_id)]))


@pytest.mark.process
@pytest.mark.parametrize("second_offset", [0, 5], ids=["same-block", "partial-block"])
def test_process_allocations_retry_lost_slots_without_partial_commit(tmp_path, monkeypatch, second_offset):
    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    path = tmp_path / "ports.db"
    pool = SandboxPortPool(path, host_port_start=21000, host_port_end=21029)
    context = multiprocessing.get_context("spawn")
    barrier = context.Barrier(2)
    results = context.Queue()
    processes = [
        context.Process(target=_allocate_worker, args=(str(path), barrier, results, user, offset))
        for user, offset in [("first", 0), ("second", second_offset)]
    ]
    try:
        for process in processes:
            process.start()
        allocations = dict(results.get(timeout=25) for _ in processes)
        for process in processes:
            process.join(timeout=5)
            assert process.exitcode == 0
        assert len(allocations["first"]) == len(allocations["second"]) == 10
        assert set(allocations["first"]).isdisjoint(allocations["second"])
        for user_id, returned in allocations.items():
            # A failed conditional UPDATE must not leave an extra partial block.
            assert [binding.host_port for binding in pool.list_user_block(user_id)] == returned
    finally:
        for process in processes:
            if process.is_alive():
                process.terminate()
                process.join(timeout=5)
        results.close()


def test_admin_bootstrap_locks_before_reads_on_independent_connections(tmp_path, monkeypatch):
    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    path = tmp_path / "admins.db"
    first, second = UserDB(path), UserDB(path)
    first_read = threading.Event()
    second_attempt = threading.Event()
    release_first = threading.Event()
    statements: dict[str, list[str]] = {"first": [], "second": []}
    connections = {}
    original_count = first._admin_count

    def paused_count(session):
        result = original_count(session)
        first_read.set()
        assert release_first.wait(timeout=5)
        return result

    monkeypatch.setattr(first, "_admin_count", paused_count)
    engine = first._sessionmaker.kw["bind"]

    def record(connection, _cursor, statement, _parameters, _context, _executemany):
        name = threading.current_thread().name
        if name.startswith("bootstrap"):
            key = "first" if name.endswith("_0") else "second"
            connections[key] = connection.connection.driver_connection
            statements[key].append(statement)
            if key == "second":
                second_attempt.set()

    sa.event.listen(engine, "before_cursor_execute", record)
    try:
        with ThreadPoolExecutor(max_workers=2, thread_name_prefix="bootstrap") as executor:
            a = executor.submit(first.ensure_admin_from_env_or_bootstrap, "first",
                                admin_user_ids=set(), admin_emails=set())
            try:
                assert first_read.wait(timeout=5)
                b = executor.submit(second.ensure_admin_from_env_or_bootstrap, "second",
                                    admin_user_ids=set(), admin_emails=set())
                assert second_attempt.wait(timeout=5)
                assert statements["first"][0] == statements["second"][0] == "BEGIN IMMEDIATE"
                assert connections["first"] is not connections["second"]
            finally:
                release_first.set()
            assert a.result(timeout=5) is True
            assert b.result(timeout=5) is False
        assert [row["user_id"] for row in first.list_admins()] == ["first"]
    finally:
        sa.event.remove(engine, "before_cursor_execute", record)
        release_first.set()


def test_block_allocation_uses_one_conditional_write_and_fast_path_is_read_only(tmp_path, monkeypatch):
    from blade_agent.services import sandbox_port_pool

    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    monkeypatch.setattr(sandbox_port_pool, "_can_bind_port", lambda *_: True)
    pool = SandboxPortPool(tmp_path / "writes.db", host_port_start=21000, host_port_end=21009)
    statements = []
    engine = pool._sessionmaker.kw["bind"]

    def record(_conn, _cursor, statement, _params, _context, _executemany):
        statements.append(statement)

    sa.event.listen(engine, "before_cursor_execute", record)
    try:
        block = pool.ensure_user_block("first")
        writes = [statement for statement in statements if statement.startswith("UPDATE")]
        assert len(writes) == 1
        assert "user_id IS NULL" in writes[0]
        statements.clear()
        assert pool.ensure_user_block("first") == block
        assert not any(statement.startswith(("UPDATE", "INSERT", "DELETE")) for statement in statements)
    finally:
        sa.event.remove(engine, "before_cursor_execute", record)


def test_postgresql_allocation_branches_keep_existing_advisory_locks(tmp_path, monkeypatch):
    from unittest.mock import MagicMock
    from blade_agent.server import auth
    from blade_agent.services import sandbox_port_pool

    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    user_db = UserDB(tmp_path / "pg-branches.db")
    pool = SandboxPortPool(tmp_path / "pg-branches.db", host_port_start=21000, host_port_end=21009)
    session = MagicMock()
    session.__enter__.return_value = session
    session.execute.return_value.rowcount = 10
    monkeypatch.setattr(auth.db, "is_postgresql", lambda _: True)
    monkeypatch.setattr(user_db, "_session", lambda: session)
    monkeypatch.setattr(user_db, "_is_admin", lambda *_: False)
    monkeypatch.setattr(user_db, "_admin_count", lambda *_: 1)
    assert not user_db.ensure_admin_from_env_or_bootstrap("u", admin_user_ids=set(), admin_emails=set())
    statement, parameters = session.execute.call_args.args
    assert str(statement) == "SELECT pg_advisory_xact_lock(:k)"
    assert parameters == {"k": auth.db.PG_ADMIN_BOOTSTRAP_LOCK_KEY}
    session.connection.assert_not_called()

    session.reset_mock()
    monkeypatch.setattr(sandbox_port_pool.db, "is_postgresql", lambda _: True)
    monkeypatch.setattr(pool, "_sessionmaker", lambda: session)
    monkeypatch.setattr(pool, "_user_block", lambda *_, **_kw: [])
    monkeypatch.setattr(pool, "_free_candidates", lambda *_: list(range(21000, 21010)))
    monkeypatch.setattr(sandbox_port_pool, "_can_bind_port", lambda *_: True)
    assert len(pool.ensure_user_block("u")) == 10
    statement, parameters = session.execute.call_args_list[0].args
    assert str(statement) == "SELECT pg_advisory_xact_lock(:k)"
    assert parameters == {"k": sandbox_port_pool.db.PG_PORT_POOL_LOCK_KEY}
    assert session.execute.call_count == 2  # Existing PG lock, then conditional claim.
    session.commit.assert_called_once()
