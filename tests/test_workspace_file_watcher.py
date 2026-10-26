from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import threading

import pytest

from blade_agent.host.workspace.file_watcher import (
    MAX_REPORTED_CHANGES,
    FileWatcher,
    changed_snapshot_paths,
)


def test_file_watcher_snapshot_tracks_visible_empty_directories(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    before = FileWatcher._take_snapshot(workspace)

    (workspace / "docs").mkdir()
    after = FileWatcher._take_snapshot(workspace)

    assert before != after
    assert "docs/" in after


def test_file_watcher_snapshot_skips_heavy_directories(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    node_modules = workspace / "node_modules"
    node_modules.mkdir()
    (node_modules / "package.txt").write_text("large", encoding="utf-8")

    snapshot = FileWatcher._take_snapshot(workspace)

    assert set(snapshot) == {"node_modules/"}


def test_file_watcher_snapshot_tracks_visible_build_directory_contents(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    before = FileWatcher._take_snapshot(workspace)
    dist = workspace / "dist"
    dist.mkdir()
    (dist / "bundle.js").write_text("large", encoding="utf-8")

    after = FileWatcher._take_snapshot(workspace)

    assert before != after
    assert set(after) == {"dist/", "dist/bundle.js"}


def test_file_watcher_snapshot_skips_hidden_entries(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    hidden_dir = workspace / ".agent" / "bg_logs"
    hidden_dir.mkdir(parents=True)
    (hidden_dir / "task.log").write_text("log", encoding="utf-8")
    (workspace / ".env").write_text("TOKEN=secret", encoding="utf-8")

    snapshot = FileWatcher._take_snapshot(workspace)

    assert snapshot == {}


@pytest.mark.asyncio
async def test_empty_workspace_start_does_not_wait_for_default_executor(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    hidden_dir = workspace / ".agents"
    hidden_dir.mkdir()
    (hidden_dir / "ignored.txt").write_text("ignored", encoding="utf-8")
    loop = asyncio.get_running_loop()
    default_executor = ThreadPoolExecutor(max_workers=1)
    loop.set_default_executor(default_executor)
    release_default_worker = threading.Event()
    blocked = loop.run_in_executor(None, release_default_worker.wait)
    watcher = FileWatcher("session-1", workspace, lambda _session_id: asyncio.sleep(0))

    try:
        await asyncio.wait_for(watcher.start(), timeout=1)
        assert watcher._last_snapshot == {}
    finally:
        await watcher.stop()
        release_default_worker.set()
        await blocked
        default_executor.shutdown(wait=True)


def test_visible_root_detection_requires_snapshot_for_visible_entries(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    assert FileWatcher._visible_root_is_empty(workspace)

    (workspace / "README.md").write_text("visible", encoding="utf-8")

    assert not FileWatcher._visible_root_is_empty(workspace)


def test_changed_snapshot_paths_reports_each_kind_and_gives_up_when_too_many() -> None:
    previous = {"a.txt": 1, "src/": 1, "src/old.py": 1, "keep.md": 1}
    current = {"a.txt": 2, "src/": 2, "src/new.py": 1, "keep.md": 1}
    assert changed_snapshot_paths(previous, current) == [
        "a.txt",
        "src/",
        "src/new.py",
        "src/old.py",
    ]
    assert changed_snapshot_paths(current, current) == []
    many = {f"f{i}.txt": 1 for i in range(MAX_REPORTED_CHANGES + 1)}
    assert changed_snapshot_paths({}, many) is None


@pytest.mark.asyncio
async def test_subscription_root_probe_does_not_block_event_loop(tmp_path, monkeypatch):
    caller_thread = threading.get_ident()
    checked = []
    original = FileWatcher._visible_root_is_empty

    def probe(path):
        checked.append(threading.get_ident())
        return original(path)

    monkeypatch.setattr(FileWatcher, "_visible_root_is_empty", staticmethod(probe))
    watcher = FileWatcher(
        "session", tmp_path, lambda _session_id: asyncio.sleep(0), offload_root_probe=True,
    )
    try:
        await watcher.start()
        assert checked and all(t != caller_thread for t in checked)
    finally:
        await watcher.stop()
