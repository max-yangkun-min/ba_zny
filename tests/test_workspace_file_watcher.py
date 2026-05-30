from __future__ import annotations

from blade_agent.host.workspace.file_watcher import FileWatcher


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
