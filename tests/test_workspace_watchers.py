from __future__ import annotations

import asyncio

import pytest

from blade_agent.server import workspace_watchers as watcher_module
from blade_agent.server.bridge import shared_viewer_room
from blade_agent.server.workspace_watchers import WorkspaceWatcherRegistry


class _FakeSocketServer:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, object], str | None]] = []

    async def emit(
        self,
        event: str,
        payload: dict[str, object],
        room: str | None = None,
    ) -> None:
        self.emitted.append((event, payload, room))


@pytest.mark.asyncio
async def test_workspace_watcher_emits_to_shared_room_only_when_session_is_shared() -> None:
    shared = False
    sio = _FakeSocketServer()
    registry = WorkspaceWatcherRegistry(sio, is_session_shared=lambda _sid: shared)  # type: ignore[arg-type]

    await registry._emit_workspace_files_changed("session-1")
    shared = True
    await registry._emit_workspace_files_changed("session-1")

    assert sio.emitted == [
        ("workspace:files_changed", {"session_id": "session-1"}, "session-1"),
        ("workspace:files_changed", {"session_id": "session-1"}, "session-1"),
        (
            "workspace:files_changed",
            {"session_id": "session-1"},
            shared_viewer_room("session-1"),
        ),
    ]


@pytest.mark.asyncio
async def test_workspace_watcher_subscribe_initializes_baseline_before_returning(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "before.txt").write_text("before", encoding="utf-8")
    sio = _FakeSocketServer()
    registry = WorkspaceWatcherRegistry(sio)  # type: ignore[arg-type]

    await registry.subscribe("sid-1", "session-1", workspace)

    try:
        watcher = registry._watchers["session-1"]
        assert watcher._last_snapshot is not None
        assert "before.txt" in watcher._last_snapshot
    finally:
        await registry.disconnect("sid-1")


@pytest.mark.asyncio
async def test_workspace_watcher_concurrent_subscribe_starts_one_watcher(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _SlowWatcher:
        started = 0
        stopped = 0

        def __init__(self, *args, **kwargs) -> None:
            del args, kwargs

        async def start(self) -> None:
            type(self).started += 1
            await asyncio.sleep(0)

        async def stop(self) -> None:
            type(self).stopped += 1

    monkeypatch.setattr(watcher_module, "FileWatcher", _SlowWatcher)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    registry = WorkspaceWatcherRegistry(_FakeSocketServer())  # type: ignore[arg-type]

    await asyncio.gather(
        registry.subscribe("sid-1", "session-1", workspace),
        registry.subscribe("sid-2", "session-1", workspace),
    )
    await registry.disconnect("sid-1")
    await registry.disconnect("sid-2")

    assert _SlowWatcher.started == 1
    assert _SlowWatcher.stopped == 1
    assert "sid-1" not in registry._sid_sessions
    assert "sid-2" not in registry._sid_sessions


@pytest.mark.asyncio
async def test_deferred_preparation_does_not_block_another_session(tmp_path):
    blocked = asyncio.Event()
    started = asyncio.Event()
    registry = WorkspaceWatcherRegistry(_FakeSocketServer())  # type: ignore[arg-type]

    async def slow():
        started.set()
        await blocked.wait()
        return tmp_path

    async def fast():
        return tmp_path

    registry.subscribe_deferred("slow", "slow-session", slow)
    await started.wait()
    registry.subscribe_deferred("fast", "fast-session", fast)
    try:
        await registry._preparations["fast-session"].task
        assert "fast-session" in registry._watchers
        assert "slow-session" not in registry._watchers
        assert not blocked.is_set()
    finally:
        await registry.disconnect("slow")
        await registry.disconnect("fast")


@pytest.mark.asyncio
async def test_disconnected_preparation_cannot_revive_or_remove_new_watch(tmp_path, monkeypatch):
    started = asyncio.Event()
    blocked = asyncio.Event()
    instances = []

    class Watcher:
        def __init__(self, *, workspace_path, **kwargs):
            self.path, self.stopped = workspace_path, False
            instances.append(self)

        async def start(self):
            if self.path.name == "old":
                started.set()
                await blocked.wait()

        async def stop(self):
            self.stopped = True

    monkeypatch.setattr(watcher_module, "FileWatcher", Watcher)
    registry = WorkspaceWatcherRegistry(_FakeSocketServer())  # type: ignore[arg-type]

    async def old():
        return tmp_path / "old"

    async def new():
        return tmp_path / "new"

    registry.subscribe_deferred("sid", "session", old)
    await started.wait()
    await registry.disconnect("sid")
    registry.subscribe_deferred("sid", "session", new)
    try:
        await registry._preparations["session"].task
        blocked.set()
        assert instances[0].stopped
        assert registry._watchers["session"] is instances[1]
        assert not instances[1].stopped
        assert registry._watcher_paths["session"] == (tmp_path / "new").resolve()
    finally:
        await registry.disconnect("sid")


@pytest.mark.asyncio
@pytest.mark.parametrize("old_fails", [False, True])
async def test_rebind_replaces_a_pending_missing_or_failed_path(tmp_path, old_fails):
    started, release = asyncio.Event(), asyncio.Event()
    registry = WorkspaceWatcherRegistry(_FakeSocketServer())  # type: ignore[arg-type]

    async def old():
        started.set()
        await release.wait()
        if old_fails:
            raise OSError("old workspace unavailable")
        return None

    registry.subscribe_deferred("sid", "session", old)
    await started.wait()
    replacement = asyncio.create_task(registry.rebind("session", tmp_path))
    await asyncio.sleep(0)
    release.set()
    try:
        await replacement
        assert registry._watcher_paths["session"] == tmp_path.resolve()
    finally:
        await registry.disconnect("sid")


@pytest.mark.asyncio
async def test_deferred_baseline_refreshes_files_created_during_initialization(tmp_path, monkeypatch):
    started, release = asyncio.Event(), asyncio.Event()
    instances = []

    class Watcher:
        def __init__(self, *, workspace_path, **kwargs):
            self.path = workspace_path
            self.snapshot = []
            instances.append(self)

        async def start(self):
            started.set()
            await release.wait()
            self.snapshot = [p.name for p in self.path.iterdir()]

        async def stop(self):
            pass

    monkeypatch.setattr(watcher_module, "FileWatcher", Watcher)
    sio = _FakeSocketServer()
    registry = WorkspaceWatcherRegistry(sio)  # type: ignore[arg-type]

    async def resolve():
        return tmp_path

    registry.subscribe_deferred("sid", "session", resolve)
    await started.wait()
    (tmp_path / "during.txt").write_text("created after stream subscription")
    release.set()
    try:
        await registry._preparations["session"].task
        assert instances[0].snapshot == ["during.txt"]
        assert ("workspace:files_changed", {"session_id": "session"}, "session") in sio.emitted
    finally:
        await registry.disconnect("sid")


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_caller", [False, True])
async def test_rebind_distinguishes_viewer_teardown_from_caller_cancellation(
    tmp_path, cancel_caller,
):
    started, release = asyncio.Event(), asyncio.Event()
    registry = WorkspaceWatcherRegistry(_FakeSocketServer())  # type: ignore[arg-type]

    async def resolve():
        started.set()
        await release.wait()
        return tmp_path

    registry.subscribe_deferred("sid", "session", resolve)
    await started.wait()
    preparation = registry._preparations["session"].task
    move = asyncio.create_task(registry.rebind("session", tmp_path))
    await asyncio.sleep(0)
    try:
        if cancel_caller:
            move.cancel()
            with pytest.raises(asyncio.CancelledError):
                await move
            assert not preparation.cancelled()
        else:
            await registry.disconnect("sid")
            await move
            assert preparation.cancelled()
            assert not registry._watchers and not registry._preparations
    finally:
        release.set()
        await registry.disconnect("sid")


@pytest.mark.asyncio
@pytest.mark.parametrize("moved", [False, True])
async def test_new_subscription_revalidates_an_existing_watch(tmp_path, moved):
    old_path, new_path = tmp_path / "old", tmp_path / "new"
    old_path.mkdir()
    new_path.mkdir()
    registry = WorkspaceWatcherRegistry(_FakeSocketServer())  # type: ignore[arg-type]
    await registry.subscribe("old-tab", "session", old_path)
    previous = registry._watchers["session"]
    authoritative = new_path if moved else old_path

    async def resolve():
        return authoritative

    try:
        registry.subscribe_deferred("new-tab", "session", resolve)
        await registry._preparations["session"].task
        assert registry._watcher_paths["session"] == authoritative.resolve()
        if moved:
            assert registry._watchers["session"] is not previous
            assert previous._task is None
        else:
            assert registry._watchers["session"] is previous
    finally:
        await registry.disconnect("old-tab")
        await registry.disconnect("new-tab")


@pytest.mark.asyncio
async def test_deferred_initialization_leaves_executor_capacity_for_message_routes(tmp_path):
    release, at_capacity = asyncio.Event(), asyncio.Event()
    active = peak = entered = 0
    registry = WorkspaceWatcherRegistry(_FakeSocketServer(), max_preparations=2)  # type: ignore[arg-type]

    async def resolve():
        nonlocal active, peak, entered
        active += 1
        entered += 1
        peak = max(peak, active)
        if active == 2:
            at_capacity.set()
        try:
            await release.wait()
            return tmp_path
        finally:
            active -= 1

    for i in range(5):
        registry.subscribe_deferred(f"sid-{i}", f"session-{i}", resolve)
    try:
        await at_capacity.wait()
        assert entered == 2
        release.set()
        await asyncio.gather(*(p.task for p in tuple(registry._preparations.values())))
        assert entered == 5 and peak == 2
    finally:
        for i in range(5):
            await registry.disconnect(f"sid-{i}")
