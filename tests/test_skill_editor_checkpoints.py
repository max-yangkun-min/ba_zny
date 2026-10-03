"""Integration tests for skill-editor file checkpoints.

Exercises retained snapshot policy + the runner facade restore/gating
without standing up a full Engine: a real JsonlHistoryStore drives the branch
graph, a lightweight stub provides the EngineHelperMixin's dependencies, and
the real Engine.checkout is invoked unbound to test the three modes.
"""

from __future__ import annotations

import asyncio
import shutil
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.checkpoints import ROOT_SNAPSHOT_KEY, FileSnapshotStore
from blade_agent.host.checkpoints.file_snapshots import FileSnapshotCorruptError
from blade_agent.host.engine import Engine
from blade_agent.host._engine_helpers import EngineHelperMixin
from blade_agent.host.orchestrator.chat_checkpoints import maybe_snapshot_skill_files
from blade_agent.host._async_io import run_async_cancellation_safe
from blade_agent.host.sessions import JsonlHistoryStore

pytestmark = pytest.mark.asyncio

SID = "sess-1"


class _CaptureHandler:
    def __init__(self) -> None:
        self.events: list[str] = []

    def on_event(self, event) -> None:  # EventHandler protocol
        self.events.append(event.type)


class _FakeIndex:
    def __init__(self, solution_id: str | None) -> None:
        self._solution_id = solution_id

    def get(self, session_id: str):
        return SimpleNamespace(solution_id=self._solution_id)


class _FakeManager:
    """Minimal SessionManager surface used by the file-checkpoint helpers."""

    def __init__(self, session_root: Path, sandbox: Path, store: JsonlHistoryStore, solution_id):
        self._session_root = session_root
        self._sandbox = sandbox
        self._store = store
        self.index = _FakeIndex(solution_id)

    def blade_meta_dir(self, session_id: str) -> Path:
        return self._session_root / ".blade"

    def sandbox_workspace_for_session(self, session_id: str) -> Path:
        return self._sandbox

    def history_store(self, session_id: str) -> JsonlHistoryStore:
        return self._store

    def invalidate_history_cache(self, session_id: str) -> None:
        self._store.load()


class _FixtureMaintenancePort:
    """Execute retained host file policy with an explicit offline history fixture.

    Actual cross-process lock/cancel and writer receipt behavior is covered by
    Go runner_history_handlers_test.go and runner_replay_test.go; this fixture
    does not pretend to start a runner or supply generated model output.
    """
    def __init__(self, engine):
        self.engine = engine
        self.busy = False
        self.calls = []

    async def maintain_session(self, session_id, operation, payload):
        if self.busy:
            raise ValueError("会话正在执行回溯，请等待操作完成")
        self.busy = True
        self.calls.append((operation, payload))
        async def perform():
            prepared = await Engine._prepare_checkpoint_owned(self.engine, session_id, payload)
            store = self.engine._session_manager.history_store(session_id)
            if prepared["linear"]:
                await asyncio.to_thread(store.truncate_to, prepared["target_id"] or None)
            elif prepared["record"]:
                await asyncio.to_thread(store.append, prepared["record"])
            if prepared.get("cleanup") is not None:
                await Engine._finalize_checkpoint_owned(self.engine, session_id, prepared["cleanup"])
            return prepared["result"]
        try:
            return await run_async_cancellation_safe(perform())
        finally:
            self.busy = False


class _StubEngine(EngineHelperMixin):
    def __init__(self, mgr: _FakeManager, handler: _CaptureHandler) -> None:
        self._session_manager = mgr
        self._handler = handler
        self.runner = _FixtureMaintenancePort(self)
        self.running = False

    async def has_running_chat(self, session_id):
        return self.running

    def reset_environment_context(self, session_id):
        pass

    def _event_handler_for_session(self, session_id: str):
        return self._handler


def _append(store: JsonlHistoryStore, role: str, content: str, *, branch_tip=None) -> str:
    return store.append(
        {"kind": "message", "message": {"role": role, "content": content}},
        branch_tip=branch_tip,
    )


def _skill_md(sandbox: Path) -> Path:
    return sandbox / "skill_data" / "SKILL.md"


def _build(tmp_path: Path, *, solution_id="skill_editor"):
    session_root = tmp_path / "session"
    sandbox = tmp_path / "sandbox"
    (sandbox / "skill_data").mkdir(parents=True)
    store = JsonlHistoryStore(session_root, local_writes=True)
    mgr = _FakeManager(session_root, sandbox, store, solution_id)
    handler = _CaptureHandler()
    engine = _StubEngine(mgr, handler)
    snapshots = FileSnapshotStore(session_root / ".blade" / "file-snapshots")
    return store, sandbox, engine, handler, snapshots


def _drive_two_turns(tmp_path: Path):
    """Two turns: file v1 -> (turn1) v2 -> (turn2) v3, snapshotting like chat.py."""
    store, sandbox, engine, handler, snaps = _build(tmp_path)
    md = _skill_md(sandbox)

    # Turn 1: prev_tip None -> ROOT snapshot captures the initial v1.
    md.write_text("v1", encoding="utf-8")
    snaps.snapshot(sandbox / "skill_data", ROOT_SNAPSHOT_KEY)
    u1 = _append(store, "user", "建技能")
    md.write_text("v2", encoding="utf-8")  # agent edits during the turn
    a1 = _append(store, "assistant", "好的", branch_tip=u1)
    snaps.snapshot(sandbox / "skill_data", a1)  # chat:end snapshot -> v2

    # Turn 2: prev_tip a1 -> key a1 (dedup, already v2).
    snaps.snapshot(sandbox / "skill_data", a1)
    u2 = _append(store, "user", "改一下", branch_tip=a1)
    md.write_text("v3", encoding="utf-8")
    a2 = _append(store, "assistant", "改好了", branch_tip=u2)
    snaps.snapshot(sandbox / "skill_data", a2)  # -> v3

    return store, sandbox, engine, handler, md, {"u1": u1, "a1": a1, "u2": u2, "a2": a2}


@pytest.fixture(autouse=True)
def _flag_on(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("BLADE_CHECKPOINTS_ENABLED", "true")


async def test_rewind_both_restores_files_and_conversation(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    assert md.read_text(encoding="utf-8") == "v3"

    # Rewind to before u2: files = end of turn 1 (v2), conversation tip = a1.
    result = await Engine.checkout(engine, SID, ids["u2"], "before", mode="both")
    assert md.read_text(encoding="utf-8") == "v2"
    assert store.active_branch == ids["a1"]
    assert result.get("files_restored") is True
    assert "workspace:changed" in handler.events


async def test_both_restore_settles_pending_compaction(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    # Non-linear "both" restores files + moves the branch; it must settle pending
    # compaction too, not just the linear path.
    await Engine.checkout(engine, SID, ids["u2"], "before", mode="both")
    assert engine.runner.calls[-1][0] == "checkpoint"


async def test_default_mode_is_conversation_only(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    # Omitting mode preserves the pre-existing conversation-only behavior even
    # with the feature active, so generic rewind callers don't mutate files.
    result = await Engine.checkout(engine, SID, ids["u2"], "before")
    assert store.active_branch == ids["a1"]
    assert md.read_text(encoding="utf-8") == "v3"
    assert result.get("files_restored") is False


async def test_rewind_to_first_message_restores_initial_state(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    # Before u1: target parent is None -> ROOT snapshot (v1).
    await Engine.checkout(engine, SID, ids["u1"], "before", mode="both")
    assert md.read_text(encoding="utf-8") == "v1"
    assert store.active_branch is None


async def test_conversation_mode_moves_branch_but_keeps_files(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    await Engine.checkout(engine, SID, ids["u2"], "before", mode="conversation")
    assert store.active_branch == ids["a1"]          # conversation rewound
    assert md.read_text(encoding="utf-8") == "v3"     # files untouched
    assert "workspace:changed" not in handler.events


async def test_code_mode_restores_files_without_touching_conversation(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    branch_before = store.active_branch
    markers_before = sum(1 for e in store._raw_entries if e.get("kind") == "rewind_marker")

    await Engine.checkout(engine, SID, ids["u2"], "before", mode="code")

    assert md.read_text(encoding="utf-8") == "v2"      # files restored
    assert store.active_branch == branch_before        # conversation untouched
    markers_after = sum(1 for e in store._raw_entries if e.get("kind") == "rewind_marker")
    assert markers_after == markers_before             # no rewind_marker written


async def test_flag_off_is_a_no_op(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    monkeypatch.delenv("BLADE_CHECKPOINTS_ENABLED", raising=False)

    assert engine._file_checkpoints_active(SID) is False
    await Engine.checkout(engine, SID, ids["u2"], "before", mode="both")
    assert md.read_text(encoding="utf-8") == "v3"      # files NOT restored
    assert "workspace:changed" not in handler.events


async def test_linear_rewind_drops_forward_history_and_snapshots(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    snaps = engine._file_snapshot_store(SID)
    assert snaps.has_manifest(ids["a2"]) is True  # leaf snapshot exists before

    # Linear rewind to before u2: target is a1; u2/a2 are dropped permanently.
    await Engine.checkout(engine, SID, ids["u2"], "before", mode="both", linear=True)

    assert store.active_branch == ids["a1"]
    assert md.read_text(encoding="utf-8") == "v2"
    surviving = {e.get("id") for e in store._raw_entries}
    assert ids["u1"] in surviving and ids["a1"] in surviving
    assert ids["u2"] not in surviving and ids["a2"] not in surviving
    # Only the surviving lineage's checkpoint remains — no fork to manage.
    assert [c["id"] for c in store.list_checkpoints()] == [ids["u1"]]
    # The dropped leaf's snapshot is pruned; the survivor's is kept.
    assert snaps.has_manifest(ids["a1"]) is True
    assert snaps.has_manifest(ids["a2"]) is False
    # Truncation persisted: a fresh store over the same file sees linear history.
    reloaded = JsonlHistoryStore(tmp_path / "session")
    assert ids["a2"] not in {e.get("id") for e in reloaded._raw_entries}


async def test_rewind_rejected_while_chat_is_running(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    # Simulate an active turn (e.g. another tab / direct API call).
    engine.running = True

    for mode in ("conversation", "both", "code"):
        with pytest.raises(ValueError, match="会话正在进行中"):
            await Engine.checkout(engine, SID, ids["u2"], "before", mode=mode, linear=True)
    # Files untouched and history not truncated by the rejected calls.
    assert md.read_text(encoding="utf-8") == "v3"
    assert ids["a2"] in store._by_id
    assert store.active_branch == ids["a2"]


async def test_queued_run_does_not_claim_a_local_running_reservation(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    # Enqueue acceptance is not a run_start. A real runner that already owns
    # the lock is rejected by the Go maintenance tests; no Python set is used.
    assert not await engine.has_running_chat(SID)
    await Engine.checkout(engine, SID, ids["u2"], "before", mode="both")
    assert store.active_branch == ids["a1"]


async def test_code_restore_resnapshots_current_tip(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    # Files-only restore to before u2 (target a1 = v2); conversation stays at a2.
    await Engine.checkout(engine, SID, ids["u2"], "before", mode="code")
    assert md.read_text(encoding="utf-8") == "v2"
    assert store.active_branch == ids["a2"]

    # a2's snapshot was re-recorded to the restored disk (v2), not the stale v3,
    # so continuing from a2 and later rewinding restores what the user kept.
    probe = tmp_path / "probe" / "skill_data"
    probe.mkdir(parents=True)
    engine._file_snapshot_store(SID).restore(probe, [ids["a2"]])
    assert (probe / "SKILL.md").read_text(encoding="utf-8") == "v2"


async def test_conversation_linear_rewind_resnapshots_target(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    # 仅恢复对话 + linear: truncate to a1, leave files at the current v3.
    await Engine.checkout(engine, SID, ids["u2"], "before", mode="conversation", linear=True)
    assert store.active_branch == ids["a1"]
    assert md.read_text(encoding="utf-8") == "v3"  # files untouched

    # a1's snapshot was re-recorded to the kept files (v3), not the stale v2, so a
    # later "both" rewind back here restores what the user actually kept.
    probe = tmp_path / "probe2" / "skill_data"
    probe.mkdir(parents=True)
    engine._file_snapshot_store(SID).restore(probe, [ids["a1"]])
    assert (probe / "SKILL.md").read_text(encoding="utf-8") == "v3"


async def test_switch_branch_rejected_while_chat_running(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    engine.running = True
    with pytest.raises(ValueError, match="会话正在进行中"):
        await Engine.switch_branch(engine, SID, ids["a2"])


async def test_switch_branch_settles_pending_compaction(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    # a2 is the only branch tip; switching to it must settle pending compaction
    # so a late compactor can't move active_branch after the switch/restore.
    await Engine.switch_branch(engine, SID, ids["a2"])
    assert engine.runner.calls[-1][0] == "checkpoint"


async def test_switch_branch_does_not_move_on_restore_failure(tmp_path: Path) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    before = store.active_branch
    # Corrupt the snapshot store: switching restores files first, which validates
    # blobs and raises — the branch must NOT have moved (no conversation/file desync).
    shutil.rmtree(engine._file_snapshot_store(SID)._blobs)
    with pytest.raises(FileSnapshotCorruptError):
        await Engine.switch_branch(engine, SID, ids["a2"])
    assert store.active_branch == before
    assert not engine.runner.busy


async def test_non_skill_editor_session_is_a_no_op(tmp_path: Path) -> None:
    store, sandbox, engine, handler, snaps = _build(tmp_path, solution_id="vibe_coding")
    md = _skill_md(sandbox)
    md.write_text("v1", encoding="utf-8")
    snaps.snapshot(sandbox / "skill_data", ROOT_SNAPSHOT_KEY)
    u1 = _append(store, "user", "x")
    md.write_text("v2", encoding="utf-8")

    assert engine._file_checkpoints_active(SID) is False
    await Engine.checkout(engine, SID, u1, "before", mode="both")
    assert md.read_text(encoding="utf-8") == "v2"      # untouched


async def test_snapshot_work_does_not_block_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, sandbox, engine, handler, snapshots = _build(tmp_path)
    _skill_md(sandbox).write_text("v1", encoding="utf-8")
    real_snapshot = FileSnapshotStore.snapshot
    real_has_children = JsonlHistoryStore.has_children
    real_ancestor_chain_ids = JsonlHistoryStore.ancestor_chain_ids

    def slow_snapshot(self, *args, **kwargs):
        time.sleep(0.2)
        return real_snapshot(self, *args, **kwargs)

    def slow_has_children(self, *args, **kwargs):
        time.sleep(0.2)
        return real_has_children(self, *args, **kwargs)

    def slow_ancestor_chain_ids(self, *args, **kwargs):
        time.sleep(0.2)
        return real_ancestor_chain_ids(self, *args, **kwargs)

    monkeypatch.setattr(FileSnapshotStore, "snapshot", slow_snapshot)
    monkeypatch.setattr(JsonlHistoryStore, "has_children", slow_has_children)
    monkeypatch.setattr(
        JsonlHistoryStore, "ancestor_chain_ids", slow_ancestor_chain_ids
    )
    task = asyncio.create_task(
        maybe_snapshot_skill_files(
            session_manager=engine._session_manager, session_id=SID,
            session_info=SimpleNamespace(solution_id="skill_editor"),
            user_workspace=sandbox, key=None, history_store=store,
        )
    )
    started = time.perf_counter()
    await asyncio.sleep(0.02)
    assert time.perf_counter() - started < 0.1
    await task


async def test_restore_work_does_not_block_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    real_restore = FileSnapshotStore.restore
    real_ancestor_chain_ids = JsonlHistoryStore.ancestor_chain_ids

    def slow_restore(self, *args, **kwargs):
        time.sleep(0.2)
        return real_restore(self, *args, **kwargs)

    def slow_ancestor_chain_ids(self, *args, **kwargs):
        time.sleep(0.2)
        return real_ancestor_chain_ids(self, *args, **kwargs)

    monkeypatch.setattr(FileSnapshotStore, "restore", slow_restore)
    monkeypatch.setattr(
        JsonlHistoryStore, "ancestor_chain_ids", slow_ancestor_chain_ids
    )
    task = asyncio.create_task(
        Engine.checkout(engine, SID, ids["u2"], "before", mode="both")
    )
    started = time.perf_counter()
    await asyncio.sleep(0.02)
    assert time.perf_counter() - started < 0.1
    assert engine.runner.busy
    with pytest.raises(ValueError, match="正在执行回溯"):
        await Engine.checkout(engine, SID, ids["u2"], "before", mode="both")
    await task
    assert not engine.runner.busy


async def test_checkout_history_load_is_reserved_and_does_not_block_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    real_history_store = _FakeManager.history_store

    def slow_history_store(self, session_id):
        time.sleep(0.2)
        return real_history_store(self, session_id)

    monkeypatch.setattr(_FakeManager, "history_store", slow_history_store)
    task = asyncio.create_task(
        Engine.checkout(
            engine,
            SID,
            ids["u2"],
            "before",
            mode="conversation",
        )
    )
    started = time.perf_counter()
    await asyncio.sleep(0.02)
    assert time.perf_counter() - started < 0.1
    assert engine.runner.busy
    await task
    assert store.active_branch == ids["a1"]


async def test_switch_branch_history_load_does_not_block_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    real_history_store = _FakeManager.history_store

    def slow_history_store(self, session_id):
        time.sleep(0.2)
        return real_history_store(self, session_id)

    monkeypatch.setattr(_FakeManager, "history_store", slow_history_store)
    task = asyncio.create_task(Engine.switch_branch(engine, SID, ids["a2"]))
    started = time.perf_counter()
    await asyncio.sleep(0.02)
    assert time.perf_counter() - started < 0.1
    assert engine.runner.busy
    await task
    assert store.active_branch == ids["a2"]


async def test_linear_history_truncate_does_not_block_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    real_truncate = JsonlHistoryStore.truncate_to

    def slow_truncate(self, *args, **kwargs):
        time.sleep(0.2)
        return real_truncate(self, *args, **kwargs)

    monkeypatch.setattr(JsonlHistoryStore, "truncate_to", slow_truncate)
    task = asyncio.create_task(
        Engine.checkout(
            engine,
            SID,
            ids["u2"],
            "before",
            mode="conversation",
            linear=True,
        )
    )
    started = time.perf_counter()
    await asyncio.sleep(0.02)
    assert time.perf_counter() - started < 0.1
    await task


async def test_non_linear_checkout_cannot_race_linear_truncate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    truncate_started = threading.Event()
    release_truncate = threading.Event()
    real_truncate = JsonlHistoryStore.truncate_to

    def held_truncate(self, *args, **kwargs):
        truncate_started.set()
        assert release_truncate.wait(timeout=2)
        return real_truncate(self, *args, **kwargs)

    monkeypatch.setattr(JsonlHistoryStore, "truncate_to", held_truncate)
    linear = asyncio.create_task(
        Engine.checkout(
            engine,
            SID,
            ids["u2"],
            "before",
            mode="conversation",
            linear=True,
        )
    )
    for _ in range(100):
        if truncate_started.is_set():
            break
        await asyncio.sleep(0.005)
    assert truncate_started.is_set()

    try:
        with pytest.raises(ValueError, match="正在执行回溯"):
            await Engine.checkout(
                engine,
                SID,
                ids["a2"],
                "turn_end",
                mode="conversation",
            )
    finally:
        release_truncate.set()
    await linear

    reloaded = JsonlHistoryStore(tmp_path / "session")
    assert ids["a2"] not in reloaded._by_id
    assert reloaded.active_branch == ids["a1"]


async def test_cancelled_restore_keeps_reservation_until_worker_finishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, sandbox, engine, handler, md, ids = _drive_two_turns(tmp_path)
    worker_started = threading.Event()
    release_worker = threading.Event()
    real_restore = FileSnapshotStore.restore

    def held_restore(self, *args, **kwargs):
        worker_started.set()
        assert release_worker.wait(timeout=2)
        return real_restore(self, *args, **kwargs)

    monkeypatch.setattr(FileSnapshotStore, "restore", held_restore)
    task = asyncio.create_task(
        Engine.checkout(engine, SID, ids["u2"], "before", mode="both")
    )
    for _ in range(100):
        if worker_started.is_set():
            break
        await asyncio.sleep(0.005)
    assert worker_started.is_set()

    task.cancel()
    await asyncio.sleep(0.02)
    assert not task.done()
    assert engine.runner.busy

    release_worker.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not engine.runner.busy
    assert md.read_text(encoding="utf-8") == "v2"
    assert store.active_branch == ids["a1"]
