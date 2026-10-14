from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import event

from blade_agent.host import db
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.sessions.runtime_index import SessionRuntimeIndex
from blade_agent.server.routes import sessions


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["running", "stopped", "unknown", "error"])
async def test_port_reconcile_prepares_off_loop_and_keeps_probe_policy(
    tmp_path, monkeypatch, state
):
    index = SessionIndex(tmp_path)
    bindings = SessionRuntimeIndex(tmp_path)
    for sid, user, solution in [
        ("first", "u1", "app-dev"),
        ("second", "u1", "app-dev"),
        ("daemon", "desktop-user", "app-dev"),
        ("chat", "chat-user", "general_chat"),
        ("other", "u2", "app-dev"),
    ]:
        index.create(sid, sid, user_id=user, solution_id=solution)
    bindings.bind("daemon", "daemon", daemon_id="computer")
    loop_thread = threading.get_ident()
    queries = []
    prepared = []
    probes = []
    observations = []
    reclaimed = []

    def query(*_args):
        assert threading.get_ident() != loop_thread
        queries.append(True)

    def prepare(sid):
        assert threading.get_ident() != loop_thread
        prepared.append(sid)
        if sid == "other" and state == "error":
            raise OSError("runtime preparation failed")

        async def probe(_command, **_kwargs):
            assert threading.get_ident() == loop_thread
            probes.append(sid)
            # The second user must still be reconciled after another fails.
            effective_state = state if sid == "other" else "stopped"
            return effective_state, SimpleNamespace(
                output='{"listeners": [{"port": 21001, "pid": 0, "argv": [], "cwd": ""}]}',
            )

        # No run_command/ensure method: periodic probing must not start a sandbox.
        return SimpleNamespace(sandbox=SimpleNamespace(provider=SimpleNamespace(
            probe_existing_container=probe,
        )))

    def observe(sid, user, listeners):
        assert threading.get_ident() != loop_thread
        observations.append((user, {listener.port for listener in listeners}))

    def reclaim(**kwargs):
        assert threading.get_ident() != loop_thread
        reclaimed.append((kwargs["runtime_user_id"], kwargs["listening_ports"]))
        return 0

    engine = SimpleNamespace(
        session_manager=SimpleNamespace(index=index),
        _execution_runtime=SimpleNamespace(runtime_for_session=prepare),
    )
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "get_session_runtime_index", lambda: bindings)
    monkeypatch.setattr(sessions, "get_agent_board_store", lambda: SimpleNamespace(
        reclaim_idle_port_leases=reclaim,
    ))
    monkeypatch.setattr(sessions, "get_host_id", lambda: "host")
    monkeypatch.setattr(sessions, "_sync_port_observations", observe)
    sql_engine = db.get_engine(tmp_path / ".sessions.db")
    event.listen(sql_engine, "before_cursor_execute", query)
    try:
        await sessions.reconcile_app_dev_port_leases()
    finally:
        event.remove(sql_engine, "before_cursor_execute", query)

    assert len(queries) == 2  # One filtered session query and one binding batch.
    assert len(prepared) == 2
    assert "other" in prepared
    assert len(set(prepared) & {"first", "second"}) == 1
    expected = [("u1", set())]
    if state in {"running", "stopped"}:
        expected.append(("u2", {21001} if state == "running" else set()))
    assert sorted(observations) == sorted(expected)
    assert sorted(reclaimed) == sorted(expected)
    assert len(probes) == (1 if state == "error" else 2)


@pytest.mark.asyncio
@pytest.mark.parametrize("fails", [False, True], ids=["listeners", "prepare-error"])
async def test_interactive_port_probe_prepares_off_loop(monkeypatch, fails):
    loop_thread = threading.get_ident()
    prepared = []

    async def probe(_command, **_kwargs):
        assert threading.get_ident() == loop_thread
        return "running", SimpleNamespace(timed_out=False, exit_code=0, output='{"listeners": []}')

    def prepare(sid):
        assert threading.get_ident() != loop_thread
        prepared.append(sid)
        if fails:
            raise OSError("runtime preparation failed")
        return SimpleNamespace(sandbox=SimpleNamespace(provider=SimpleNamespace(probe_existing_container=probe)))

    monkeypatch.setattr(sessions, "get_engine", lambda: SimpleNamespace(
        _execution_runtime=SimpleNamespace(runtime_for_session=prepare),
    ))
    if fails:
        with pytest.raises(HTTPException) as caught:
            await sessions._sandbox_listeners("session")
        assert caught.value.status_code == 503
        assert isinstance(caught.value.__cause__, OSError)
    else:
        assert await sessions._sandbox_listeners("session") == ()
    assert prepared == ["session"]


@pytest.mark.asyncio
@pytest.mark.parametrize("worker", ["single", "daemon", "http"])
async def test_periodic_probe_runs_only_on_owner_worker(monkeypatch, worker):
    from blade_agent.server.app import _run_app_dev_port_reconciler

    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    monkeypatch.delenv("BLADE_AGENT_DAEMON_WORKER_URL", raising=False)
    if worker == "daemon":
        monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
    elif worker == "http":
        monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18019")
    calls = []

    async def reconcile():
        calls.append(True)
        raise asyncio.CancelledError

    monkeypatch.setattr(sessions, "reconcile_app_dev_port_leases", reconcile)
    if worker == "http":
        await _run_app_dev_port_reconciler(60)
        assert calls == []
    else:
        with pytest.raises(asyncio.CancelledError):
            await _run_app_dev_port_reconciler(60)
        assert calls == [True]
