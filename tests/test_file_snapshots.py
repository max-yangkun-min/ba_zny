"""Unit tests for the content-addressed FileSnapshotStore (skill_data/ snapshots)."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from blade_agent.host.checkpoints import FileSnapshotStore
from blade_agent.host.checkpoints.file_snapshots import FileSnapshotCorruptError


def _blob_count(root: Path) -> int:
    blobs = root / "blobs"
    return len(list(blobs.iterdir())) if blobs.is_dir() else 0


def _make(tmp_path: Path) -> tuple[Path, Path, FileSnapshotStore]:
    src = tmp_path / "skill_data"
    src.mkdir()
    (src / "SKILL.md").write_text("v1", encoding="utf-8")
    (src / "sub").mkdir()
    (src / "sub" / "tools.py").write_text("print(1)", encoding="utf-8")
    root = tmp_path / ".blade" / "file-snapshots"
    return src, root, FileSnapshotStore(root)


def test_snapshot_then_restore_round_trips(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    assert store.snapshot(src, "k0") is True

    (src / "SKILL.md").write_text("v2", encoding="utf-8")
    assert store.restore(src, ["k0"]) is True
    assert (src / "SKILL.md").read_text(encoding="utf-8") == "v1"
    assert (src / "sub" / "tools.py").read_text(encoding="utf-8") == "print(1)"


def test_snapshot_dedup_writes_one_new_blob(tmp_path: Path) -> None:
    src, root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    assert _blob_count(root) == 2  # SKILL.md(v1) + tools.py

    (src / "SKILL.md").write_text("v2", encoding="utf-8")
    store.snapshot(src, "k1")
    assert _blob_count(root) == 3  # only the new v1->v2 content is added


def test_snapshot_is_write_once_per_key(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    assert store.snapshot(src, "k0") is True
    # A key (= conversation tip) is immutable: re-snapshotting with DIFFERENT
    # content must not overwrite it, so the historical record stays intact.
    (src / "SKILL.md").write_text("v2", encoding="utf-8")
    assert store.snapshot(src, "k0") is False
    store.restore(src, ["k0"])
    assert (src / "SKILL.md").read_text(encoding="utf-8") == "v1"


def test_overwrite_recaptures_changed_files_under_same_key(tmp_path: Path) -> None:
    # The turn-start trigger uses overwrite=True so a manual edit between turns
    # (same tip) is captured rather than skipped by write-once.
    src, _root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    (src / "SKILL.md").write_text("edited-between-turns", encoding="utf-8")
    assert store.snapshot(src, "k0", overwrite=True) is True

    (src / "SKILL.md").write_text("scratch", encoding="utf-8")
    store.restore(src, ["k0"])
    assert (src / "SKILL.md").read_text(encoding="utf-8") == "edited-between-turns"


def test_restore_deletes_files_created_after_snapshot(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    (src / "extra.txt").write_text("temp", encoding="utf-8")
    (src / "newdir").mkdir()
    (src / "newdir" / "x.py").write_text("x", encoding="utf-8")

    assert store.restore(src, ["k0"]) is True
    assert not (src / "extra.txt").exists()
    assert not (src / "newdir").exists()  # emptied dir is pruned


def test_restore_recreates_deleted_file(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    (src / "sub" / "tools.py").unlink()

    assert store.restore(src, ["k0"]) is True
    assert (src / "sub" / "tools.py").read_text(encoding="utf-8") == "print(1)"


def test_restore_walks_to_nearest_ancestor(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    store.snapshot(src, "present")
    # First key is missing -> falls through to the present one.
    assert store.restore(src, ["missing-1", "missing-2", "present"]) is True


def test_restore_returns_false_when_no_manifest(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    assert store.restore(src, ["nope", "__root__"]) is False


def test_restore_raises_on_missing_blob_without_mutating(tmp_path: Path) -> None:
    src, root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    # Corrupt the store: drop a blob the manifest references.
    blob = next((root / "blobs").iterdir())
    blob.unlink()
    (src / "SKILL.md").write_text("dirty", encoding="utf-8")

    with pytest.raises(FileSnapshotCorruptError):
        store.restore(src, ["k0"])
    # Validation happens before any deletion → skill_data is left untouched.
    assert (src / "SKILL.md").read_text(encoding="utf-8") == "dirty"


def test_restore_replaces_dir_where_file_is_wanted(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    # SKILL.md becomes a directory before restore.
    (src / "SKILL.md").unlink()
    (src / "SKILL.md").mkdir()
    (src / "SKILL.md" / "inner.txt").write_text("x", encoding="utf-8")

    assert store.restore(src, ["k0"]) is True
    assert (src / "SKILL.md").is_file()
    assert (src / "SKILL.md").read_text(encoding="utf-8") == "v1"


def test_empty_directory_survives_restore(tmp_path: Path) -> None:
    # Skill scaffold dirs (e.g. resource/agent) start empty; a restore must not
    # delete them just because they hold no files.
    src, _root, store = _make(tmp_path)
    (src / "resource" / "agent").mkdir(parents=True)
    (src / "resource" / "tool").mkdir()
    store.snapshot(src, "k0")

    shutil.rmtree(src / "resource")
    assert store.restore(src, ["k0"]) is True
    assert (src / "resource" / "agent").is_dir()
    assert (src / "resource" / "tool").is_dir()


def test_pycache_and_pyc_are_excluded(tmp_path: Path) -> None:
    src, root, store = _make(tmp_path)
    (src / "__pycache__").mkdir()
    (src / "__pycache__" / "tools.cpython-312.pyc").write_bytes(b"\xcb\x0d\x0d\x0a")
    (src / "stray.pyc").write_bytes(b"\x00\x01")

    assert store.snapshot(src, "k0") is True
    # Only SKILL.md + sub/tools.py get blobs; the .pyc files are skipped.
    assert _blob_count(root) == 2

    # Restore leaves the ignored build junk untouched (not deleted).
    assert store.restore(src, ["k0"]) is True
    assert (src / "__pycache__" / "tools.cpython-312.pyc").exists()
    assert (src / "stray.pyc").exists()


def test_executable_bit_preserved_on_restore(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    (src / "scripts").mkdir()
    sh = src / "scripts" / "run.sh"
    sh.write_text("#!/bin/sh\necho hi\n", encoding="utf-8")
    sh.chmod(0o755)
    store.snapshot(src, "k0")

    sh.write_text("tampered", encoding="utf-8")
    sh.chmod(0o644)
    assert store.restore(src, ["k0"]) is True
    restored = src / "scripts" / "run.sh"
    assert restored.read_text(encoding="utf-8") == "#!/bin/sh\necho hi\n"
    assert restored.stat().st_mode & 0o111  # +x restored (not lost to the temp-file copy)


def test_executable_bit_cleared_on_restore_when_checkpoint_not_executable(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)  # SKILL.md is non-executable here
    store.snapshot(src, "k0")
    (src / "SKILL.md").chmod(0o755)  # later turn adds +x, content unchanged
    assert store.restore(src, ["k0"]) is True
    assert not ((src / "SKILL.md").stat().st_mode & 0o111)  # +x faithfully cleared


def test_restore_refuses_symlinked_root(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    # Replace skill_data with a symlink pointing outside the workspace.
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "victim.txt").write_text("keep", encoding="utf-8")
    shutil.rmtree(src)
    src.symlink_to(outside)

    with pytest.raises(FileSnapshotCorruptError):
        store.restore(src, ["k0"])
    # The link target must be left completely untouched.
    assert (outside / "victim.txt").read_text(encoding="utf-8") == "keep"


def test_missing_source_dir_snapshots_empty_and_restore_empties(tmp_path: Path) -> None:
    src, _root, store = _make(tmp_path)
    missing = tmp_path / "does_not_exist"
    assert store.snapshot(missing, "empty") is True  # empty manifest written

    assert store.restore(src, ["empty"]) is True
    assert list(src.rglob("*")) == []  # reconciled to the empty snapshot
