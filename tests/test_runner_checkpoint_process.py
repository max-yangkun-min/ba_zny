"""Public checkout through the real Go writer and Python maintenance callback."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
import socket
import subprocess
import threading
from types import SimpleNamespace

from fastapi import FastAPI
import httpx
import pytest
import pytest_asyncio
import uvicorn

from blade_agent.host.sessions import SessionManager
from blade_agent.host.checkpoints import FileSnapshotStore
from blade_agent.host.sessions.image_migration import try_history_guard
from blade_agent.server import deps, runner_maintenance, service_auth
from blade_agent.server.routes import sessions
from blade_agent.server.runner_adapter import RunnerAdapter
from blade_agent.server.runner_client import RunnerInternalClient
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


@pytest.fixture(scope="module")
def checkpoint_binary(tmp_path_factory):
    binary = tmp_path_factory.mktemp("checkpoint-go") / "server.test"
    result = subprocess.run(["go", "test", "-c", "-o", str(binary), "./internal/server"],
                            cwd=Path(__file__).parents[1] / "ba", capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stderr
    return binary


@pytest_asyncio.fixture
async def checkpoint_service(tmp_path, monkeypatch, checkpoint_binary):
    manager = SessionManager(tmp_path / "workspace")
    bind_offline_history(manager)
    manager.create_session("s1", "checkout fixture", user_id="u")
    store = manager.history_store("s1")
    user = store.append({"kind": "message", "id": "msg:user", "message": {"role": "user", "content": "fixture input"}})
    assistant = store.append({"kind": "message", "id": "msg:assistant", "message": {"role": "assistant", "content": "fixture output"}})
    engine = make_context_engine(tmp_path, manager)
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    service_auth.configure(manager.workspace)
    service_auth._load_or_create_key()
    app = FastAPI()
    app.include_router(sessions.router)
    app.include_router(runner_maintenance.router)
    app.dependency_overrides[sessions.get_current_user_id] = lambda: "u"
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    python_url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    python_task = asyncio.create_task(server.serve(sockets=[listener]))
    process = None
    runner_client = None
    try:
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(0.01)
        ready = tmp_path / "go-ready"
        process = await asyncio.create_subprocess_exec(
            str(checkpoint_binary), "-test.run=^TestCheckpointFixtureServer$", "-test.v",
            env={**os.environ, "BLADE_CHECKPOINT_WORKSPACE": str(manager.workspace),
                 "BLADE_CHECKPOINT_PYTHON_URL": python_url, "BLADE_CHECKPOINT_READY_FILE": str(ready)},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        async with asyncio.timeout(10):
            while not ready.exists():
                if process.returncode is not None:
                    stdout, stderr = await process.communicate()
                    pytest.fail(stdout.decode() + stderr.decode())
                await asyncio.sleep(0.01)
        go_url = ready.read_text()
        runner_client = RunnerInternalClient(go_url)
        engine.set_runner(RunnerAdapter(engine, None, runner_client, None))
        errors = []

        async def record_error(response):
            if response.is_error:
                await response.aread()
                errors.append((response.status_code, response.text))

        runner_client._client.event_hooks["response"].append(record_error)
        async with httpx.AsyncClient(base_url=python_url) as public, httpx.AsyncClient(base_url=go_url) as history:
            yield SimpleNamespace(public=public, history=history, manager=manager,
                                  user=user, assistant=assistant, errors=errors, engine=engine,
                                  runner_client=runner_client)
    finally:
        if runner_client is not None:
            await runner_client.close()
        if process is not None:
            stdout, stderr = await asyncio.wait_for(process.communicate(), 10)
            assert process.returncode == 0, stdout.decode() + stderr.decode()
        server.should_exit = True
        await asyncio.wait_for(python_task, 5)
        listener.close()


@pytest.mark.parametrize("target,position,linear,expected_tip", [
    ("user", "before", False, None),
    ("assistant", "before", False, "msg:user"),
    ("user", "turn_end", False, "msg:assistant"),
    ("assistant", "before", True, "msg:user"),
])
async def test_public_checkout_accepts_real_history_node(checkpoint_service, monkeypatch, target, position, linear, expected_tip):
    fixture = checkpoint_service
    prepare = fixture.engine._prepare_checkpoint_owned
    locked = []

    async def check_owned(*args):
        with try_history_guard(fixture.manager.history_dir("s1") / "session.jsonl") as acquired:
            locked.append(not acquired)
        return await prepare(*args)

    monkeypatch.setattr(fixture.engine, "_prepare_checkpoint_owned", check_owned)
    history = await fixture.history.get("/api/sessions/s1/history", headers={"Authorization": "Bearer fixture"})
    assert history.status_code == 200, history.text
    nodes = history.json()["nodes"]
    assert any(node["id"] == fixture.user for node in nodes)
    response = await fixture.public.post("/api/sessions/s1/checkout", json={
        "checkpoint_id": getattr(fixture, target), "position": position, "mode": "conversation", "linear": linear,
    })
    assert response.status_code == 200, (response.text, fixture.errors)
    assert response.json()["branch_tip"] == expected_tip
    assert fixture.manager.history_store("s1").active_branch == expected_tip
    assert locked == [True]


async def test_public_checkout_rejects_unknown_id_without_changing_branch(checkpoint_service):
    fixture = checkpoint_service
    response = await fixture.public.post("/api/sessions/s1/checkout", json={
        "checkpoint_id": "msg:missing", "position": "before", "mode": "conversation",
    })
    assert response.status_code == 400, (response.text, fixture.errors)
    assert response.json()["detail"] == "回溯位置不存在或参数无效"
    assert fixture.manager.history_store("s1").active_branch == fixture.assistant


async def test_public_checkout_reports_held_writer_as_conflict(checkpoint_service):
    fixture = checkpoint_service
    with try_history_guard(fixture.manager.history_dir("s1") / "session.jsonl") as acquired:
        assert acquired
        response = await fixture.public.post("/api/sessions/s1/checkout", json={
            "checkpoint_id": fixture.user, "position": "before", "mode": "conversation",
        })
    assert response.status_code == 409, (response.text, fixture.errors)
    assert response.json()["detail"] == "会话正在执行其他操作，请稍后重试"
    assert fixture.manager.history_store("s1").active_branch == fixture.assistant


async def test_public_checkout_keeps_internal_failure_500_without_exposing_its_body(checkpoint_service, monkeypatch):
    fixture = checkpoint_service

    async def fail(*args):
        raise RuntimeError("fixture-private-traceback-and-SQL")

    monkeypatch.setattr(fixture.engine, "_prepare_checkpoint_owned", fail)
    response = await fixture.public.post("/api/sessions/s1/checkout", json={
        "checkpoint_id": fixture.user, "position": "before", "mode": "conversation",
    })
    assert response.status_code == 500, (response.text, fixture.errors)
    assert response.json()["detail"] == "回溯操作失败，请刷新会话后重试"
    assert "fixture-private" not in response.text and "/internal/" not in response.text
    assert fixture.errors[0][0] == 500
    assert "fixture-private" in fixture.errors[0][1]
    assert fixture.manager.history_store("s1").active_branch == fixture.assistant


@pytest.mark.parametrize("content", ["技能推荐内容", "技能推荐\u0085内容"])
async def test_public_switch_branch_restores_context_tip(checkpoint_service, content):
    fixture = checkpoint_service
    context_id = "ctx:skill-recommendations"
    await fixture.runner_client.request("history/write", {
        "session_id": "s1", "command_id": "context-branch", "kind": "AppendRecord",
        "write": {"branch_tip": fixture.assistant, "record": {
            "kind": "context", "id": context_id, "parent_id": fixture.user,
            "loop_name": "root", "message": {"role": "user", "content": content},
            "source": {"kind": "skill-recommendations", "form": "snapshot", "key": "recall"},
            "data": {"contribution_name": "skill-recommendations", "action": "published"},
        }},
    })
    headers = {"Authorization": "Bearer fixture"}
    response = await fixture.history.get("/api/sessions/s1/history", headers=headers)
    assert response.status_code == 200, response.text
    new_tip = response.json()["active_branch"]
    assert new_tip == context_id
    assert new_tip in response.json()["branches"]
    assert any(node["id"] == new_tip and node["kind"] == "context" for node in response.json()["nodes"])
    for tip in (fixture.assistant, new_tip):
        response = await fixture.public.post("/api/sessions/s1/switch-branch", json={"checkpoint_id": tip})
        assert response.status_code == 200, (response.text, fixture.errors)
        assert response.json()["leaf_id"] == tip
    store = fixture.manager.history_store("s1")
    assert store.active_branch == new_tip
    assert store.entries()[-1]["message"]["content"] == content


def _install_file_snapshots(fixture, monkeypatch):
    event_loop_thread = threading.get_ident()

    def active(_sid):
        assert threading.get_ident() != event_loop_thread
        return True

    monkeypatch.setattr(fixture.engine, "_file_checkpoints_active", active)
    files = fixture.manager.sandbox_workspace_for_session("s1") / "skill_data"
    files.mkdir(parents=True, exist_ok=True)
    source = files / "SKILL.md"
    snapshots = FileSnapshotStore(fixture.manager.blade_meta_dir("s1") / "file-snapshots")
    source.write_text("target content", encoding="utf-8")
    snapshots.snapshot(files, fixture.user)
    source.write_text("later content", encoding="utf-8")
    snapshots.snapshot(files, fixture.assistant)
    source.write_text("kept working files", encoding="utf-8")
    return files, snapshots


def _snapshot_bytes(fixture):
    root = fixture.manager.blade_meta_dir("s1") / "file-snapshots"
    return {str(path.relative_to(root)): path.read_bytes() for path in root.rglob("*") if path.is_file()}


@pytest.mark.parametrize("mode", ["conversation", "both"])
async def test_linear_truncate_io_failure_preserves_target_and_future_snapshots(checkpoint_service, monkeypatch, mode):
    fixture = checkpoint_service
    _, snapshots = _install_file_snapshots(fixture, monkeypatch)
    before = _snapshot_bytes(fixture)
    history_path = fixture.manager.history_dir("s1") / "session.jsonl"
    history_before = history_path.read_bytes()
    prepare = fixture.engine._prepare_checkpoint_owned

    async def fail_truncate(*args):
        result = await prepare(*args)
        # The real Go writer cannot remove a nonempty staging directory. This
        # fails before its atomic replacement while keeping history readable.
        staging = history_path.parent / ".session.jsonl.truncate.tmp"
        staging.mkdir()
        (staging / "blocker").write_text("fault injection", encoding="utf-8")
        return result

    monkeypatch.setattr(fixture.engine, "_prepare_checkpoint_owned", fail_truncate)
    response = await fixture.public.post("/api/sessions/s1/checkout", json={
        "checkpoint_id": fixture.assistant, "position": "before", "mode": mode, "linear": True,
    })
    assert response.status_code == 500, (response.text, fixture.errors)
    assert history_path.read_bytes() == history_before
    assert snapshots.has_manifest(fixture.user)
    assert snapshots.has_manifest(fixture.assistant)
    assert _snapshot_bytes(fixture) == before


async def test_linear_commit_then_resnapshot_and_prune(checkpoint_service, monkeypatch, tmp_path):
    fixture = checkpoint_service
    _, snapshots = _install_file_snapshots(fixture, monkeypatch)
    response = await fixture.public.post("/api/sessions/s1/checkout", json={
        "checkpoint_id": fixture.assistant, "position": "before", "mode": "conversation", "linear": True,
    })
    assert response.status_code == 200, (response.text, fixture.errors)
    assert response.json()["branch_tip"] == fixture.user
    assert fixture.manager.history_store("s1").active_branch == fixture.user
    assert not snapshots.has_manifest(fixture.assistant)
    restored = tmp_path / "restore-probe"
    snapshots.restore(restored, [fixture.user])
    assert (restored / "SKILL.md").read_text(encoding="utf-8") == "kept working files"


@pytest.mark.parametrize("failure", ["resnapshot", "prune"])
async def test_checkpoint_cleanup_failure_reports_committed_history(checkpoint_service, monkeypatch, failure, tmp_path):
    from blade_agent.host.checkpoints import file_snapshots

    fixture = checkpoint_service
    _, snapshots = _install_file_snapshots(fixture, monkeypatch)
    before = _snapshot_bytes(fixture)
    resets = []
    monkeypatch.setattr(fixture.engine, "reset_environment_context", lambda sid: resets.append(sid))
    if failure == "resnapshot":
        finish = file_snapshots._finish_temp
        target_manifest = snapshots._manifest_path(fixture.user)

        def fail_replace(source, destination):
            if destination == target_manifest:
                raise OSError("fixture-private-disk-error-before-replace")
            return finish(source, destination)

        monkeypatch.setattr(file_snapshots, "_finish_temp", fail_replace)
    else:
        def fail_prune(*_args):
            raise OSError("fixture-private-disk-error-pruning")

        monkeypatch.setattr(FileSnapshotStore, "prune_keys", fail_prune)
    response = await fixture.public.post("/api/sessions/s1/checkout", json={
        "checkpoint_id": fixture.assistant, "position": "before", "mode": "conversation", "linear": True,
    })
    assert response.status_code == 200, (response.text, fixture.errors)
    result = response.json()
    assert result["branch_tip"] == fixture.user
    assert result["history_committed"] is True
    assert result["file_checkpoint_cleanup_failed"] is True
    assert "历史已回溯" in result["warning"]
    assert "fixture-private" not in response.text
    assert fixture.manager.history_store("s1").active_branch == fixture.user
    assert snapshots.has_manifest(fixture.assistant)
    assert resets == ["s1"]
    if failure == "resnapshot":
        after = _snapshot_bytes(fixture)
        assert {key: after[key] for key in before} == before
        assert all(key.startswith("blobs/") for key in after.keys() - before.keys())
        restored = tmp_path / "restore-after-resnapshot-failure"
        snapshots.restore(restored, [fixture.user])
        assert (restored / "SKILL.md").read_text(encoding="utf-8") == "target content"
        snapshots.restore(restored, [fixture.assistant])
        assert (restored / "SKILL.md").read_text(encoding="utf-8") == "later content"
    else:
        restored = tmp_path / "restore-after-prune-failure"
        snapshots.restore(restored, [fixture.user])
        assert (restored / "SKILL.md").read_text(encoding="utf-8") == "kept working files"


@pytest.mark.parametrize("caller", ["public-disconnect", "facade-cancel"])
async def test_checkpoint_commit_cancellation_keeps_writer_until_cleanup_finishes(checkpoint_service, monkeypatch, caller):
    fixture = checkpoint_service
    _, snapshots = _install_file_snapshots(fixture, monkeypatch)
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    prune = FileSnapshotStore.prune_keys
    resets = []
    monkeypatch.setattr(fixture.engine, "reset_environment_context", lambda sid: resets.append(sid))

    def hold_prune(store, keys):
        entered.set()
        assert release.wait(10), "test did not release cleanup worker"
        try:
            prune(store, keys)
        finally:
            finished.set()

    monkeypatch.setattr(FileSnapshotStore, "prune_keys", hold_prune)
    payload = {"checkpoint_id": fixture.assistant, "position": "before", "mode": "conversation", "linear": True}
    if caller == "public-disconnect":
        task = asyncio.create_task(fixture.public.post("/api/sessions/s1/checkout", json=payload))
    else:
        task = asyncio.create_task(fixture.engine.checkout("s1", fixture.assistant, "before", mode="conversation", linear=True))
    history_path = fixture.manager.history_dir("s1") / "session.jsonl"
    try:
        async with asyncio.timeout(10):
            while not entered.is_set():
                await asyncio.sleep(0.01)
        assert fixture.manager.history_store("s1").active_branch == fixture.user
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.sleep(0.05)
        with try_history_guard(history_path) as acquired:
            assert not acquired, "caller cancellation released the writer during snapshot cleanup"
        assert not finished.is_set()
        assert snapshots.has_manifest(fixture.assistant)
    finally:
        release.set()
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    async with asyncio.timeout(10):
        while True:
            with try_history_guard(history_path) as acquired:
                if acquired:
                    break
            await asyncio.sleep(0.01)
    assert finished.is_set()
    assert not snapshots.has_manifest(fixture.assistant)
    assert resets == ["s1"]
