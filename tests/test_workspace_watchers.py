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
