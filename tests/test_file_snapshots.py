"""Unit tests for the content-addressed FileSnapshotStore (skill_data/ snapshots)."""

from __future__ import annotations

import json
import os
import shutil
import threading
from pathlib import Path

import pytest

from blade_agent.host.checkpoints import FileSnapshotStore
from blade_agent.host.checkpoints import file_snapshots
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


def test_generated_trees_are_pruned_before_descent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src, root, store = _make(tmp_path)
    for name in ("node_modules", "dist", ".venv", ".git"):
        generated = src / name / "deep"
        generated.mkdir(parents=True)
        (generated / "large.js").write_bytes(b"x" * 4096)

    real_scandir = os.scandir

    def guarded_scandir(path):
        assert not any(
            part in {"node_modules", "dist", ".venv", ".git"}
            for part in Path(path).parts
        )
        return real_scandir(path)

    monkeypatch.setattr(os, "scandir", guarded_scandir)
    assert store.snapshot(src, "k0") is True
    assert _blob_count(root) == 2

    # Ignored build/dependency data is outside checkpoint ownership and survives
    # restore untouched.
    assert store.restore(src, ["k0"]) is True
    assert (src / "node_modules" / "deep" / "large.js").exists()


def test_regular_files_matching_ignored_directory_names_are_tracked(
    tmp_path: Path,
) -> None:
    src, _root, store = _make(tmp_path)
    scripts = src / "scripts"
    scripts.mkdir()
    tracked = [src / "build", src / "dist", scripts / "target"]
    for path in tracked:
        path.write_text(f"saved:{path.name}", encoding="utf-8")

    assert store.snapshot(src, "k0") is True
    for path in tracked:
        path.write_text("scratch", encoding="utf-8")

    assert store.restore(src, ["k0"]) is True
    for path in tracked:
        assert path.read_text(encoding="utf-8") == f"saved:{path.name}"


def test_ancestor_stats_skip_hashing_and_reuse_manifest_storage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src, root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    ingested: list[Path] = []
    real_ingest = store._ingest_blob

    def counting_ingest(path: Path):
        ingested.append(path)
        return real_ingest(path)

    monkeypatch.setattr(store, "_ingest_blob", counting_ingest)
    # This test isolates the known-stable fast path. Racy signatures are covered
    # separately below.
    with monkeypatch.context() as stable_stats:
        stable_stats.setattr(
            file_snapshots, "_stat_signature_is_reusable", lambda *_args: True
        )
        assert store.snapshot(src, "k1", base_keys=["k0"]) is True
    assert ingested == []
    k0 = root / "manifests" / "k0.json"
    k1 = root / "manifests" / "k1.json"
    assert k0.stat().st_ino == k1.stat().st_ino

    (src / "SKILL.md").write_text("v2", encoding="utf-8")
    assert store.snapshot(src, "k2", base_keys=["k1"]) is True
    assert src / "SKILL.md" in ingested


def test_racy_same_stat_signature_is_rehashed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src, _root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    base = store._load_manifest("k0")
    assert base is not None
    skill_signature = base["stats"]["SKILL.md"]
    racy_ns = max(skill_signature[1], skill_signature[2])
    manifest_path = store._manifest_path("k0")
    os.utime(manifest_path, ns=(racy_ns, racy_ns))

    (src / "SKILL.md").write_text("v2", encoding="utf-8")
    real_signature = file_snapshots._stat_signature

    def collide_skill_signature(stat_result):
        signature = real_signature(stat_result)
        if signature[0] == len("v2"):
            return skill_signature
        return signature

    monkeypatch.setattr(file_snapshots, "_stat_signature", collide_skill_signature)
    assert store.snapshot(src, "k1", base_keys=["k0"]) is True

    (src / "SKILL.md").write_text("scratch", encoding="utf-8")
    assert store.restore(src, ["k1"]) is True
    assert (src / "SKILL.md").read_text(encoding="utf-8") == "v2"


def test_many_changed_files_are_ingested_in_parallel(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src, _root, store = _make(tmp_path)
    extra = src / "extra.py"
    extra.write_text("v1", encoding="utf-8")
    store.snapshot(src, "k0")

    (src / "SKILL.md").write_text("v2", encoding="utf-8")
    extra.write_text("extra-v2", encoding="utf-8")
    monkeypatch.setattr(file_snapshots, "_PARALLEL_INGEST_MIN_FILES", 2)
    monkeypatch.setattr(file_snapshots, "_MAX_INGEST_WORKERS", 2)
    barrier = threading.Barrier(2)
    real_fsync = file_snapshots._fsync_staged_file

    def synchronized_fsync(path: Path):
        barrier.wait(timeout=2)
        return real_fsync(path)

    monkeypatch.setattr(file_snapshots, "_fsync_staged_file", synchronized_fsync)
    assert store.snapshot(src, "k1", base_keys=["k0"]) is True

    (src / "SKILL.md").write_text("scratch", encoding="utf-8")
    extra.write_text("scratch", encoding="utf-8")
    assert store.restore(src, ["k1"]) is True
    assert (src / "SKILL.md").read_text(encoding="utf-8") == "v2"
    assert extra.read_text(encoding="utf-8") == "extra-v2"


def test_parallel_ingest_deduplicates_identical_new_content(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src, root, store = _make(tmp_path)
    extra = src / "extra.py"
    extra.write_text("extra-v1", encoding="utf-8")
    store.snapshot(src, "k0")

    (src / "SKILL.md").write_text("shared-v2", encoding="utf-8")
    extra.write_text("shared-v2", encoding="utf-8")
    monkeypatch.setattr(file_snapshots, "_PARALLEL_INGEST_MIN_FILES", 2)
    fsynced: list[Path] = []
    real_fsync = file_snapshots._fsync_staged_file

    def counting_fsync(path: Path):
        fsynced.append(path)
        return real_fsync(path)

    monkeypatch.setattr(file_snapshots, "_fsync_staged_file", counting_fsync)
    blobs_before = _blob_count(root)
    assert store.snapshot(src, "k1", base_keys=["k0"]) is True
    assert len(fsynced) == 1
    assert _blob_count(root) == blobs_before + 1


def test_parallel_ingest_failure_does_not_publish_manifest_or_leave_temps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src, root, store = _make(tmp_path)
    extra = src / "extra.py"
    extra.write_text("extra-v1", encoding="utf-8")
    store.snapshot(src, "k0")

    (src / "SKILL.md").write_text("skill-v2", encoding="utf-8")
    extra.write_text("extra-v2", encoding="utf-8")
    monkeypatch.setattr(file_snapshots, "_PARALLEL_INGEST_MIN_FILES", 2)
    monkeypatch.setattr(file_snapshots, "_MAX_INGEST_WORKERS", 2)
    calls: list[Path] = []
    calls_lock = threading.Lock()
    real_fsync = file_snapshots._fsync_staged_file

    def failing_fsync(path: Path):
        with calls_lock:
            call_number = len(calls)
            calls.append(path)
        if call_number == 0:
            raise OSError("simulated fsync failure")
        return real_fsync(path)

    monkeypatch.setattr(file_snapshots, "_fsync_staged_file", failing_fsync)
    with pytest.raises(OSError, match="simulated fsync failure"):
        store.snapshot(src, "k1", base_keys=["k0"])

    assert len(calls) == 2  # every submitted worker settled before cleanup
    assert not (root / "manifests" / "k1.json").exists()
    assert list((root / "blobs").glob(".*.tmp")) == []


def test_prune_garbage_collects_only_unreferenced_blobs(tmp_path: Path) -> None:
    src, root, store = _make(tmp_path)
    store.snapshot(src, "k0")
    k0_manifest = store._load_manifest("k0")
    assert k0_manifest is not None
    shared_hashes = set(k0_manifest["files"].values())

    (src / "SKILL.md").write_text("v2", encoding="utf-8")
    store.snapshot(src, "k1", base_keys=["k0"])
    k1_manifest = store._load_manifest("k1")
    assert k1_manifest is not None
    abandoned_hashes = set(k1_manifest["files"].values()) - shared_hashes
    assert len(abandoned_hashes) == 1

    store.prune_keys(["k1"])
    assert not (root / "manifests" / "k1.json").exists()
    assert all((root / "blobs" / sha).exists() for sha in shared_hashes)
    assert all(not (root / "blobs" / sha).exists() for sha in abandoned_hashes)


def test_legacy_structured_manifest_restores_and_upgrades(tmp_path: Path) -> None:
    src, root, store = _make(tmp_path)
    store.snapshot(src, "legacy")
    normalized = store._load_manifest("legacy")
    assert normalized is not None
    (root / "manifests" / "legacy.json").write_text(
        json.dumps(
            {
                "files": normalized["files"],
                "dirs": normalized["dirs"],
                "modes": normalized["modes"],
            }
        ),
        encoding="utf-8",
    )

    (src / "SKILL.md").write_text("dirty", encoding="utf-8")
    assert store.restore(src, ["legacy"]) is True
    assert (src / "SKILL.md").read_text(encoding="utf-8") == "v1"

    store.snapshot(src, "upgraded", base_keys=["legacy"])
    upgraded = json.loads((root / "manifests" / "upgraded.json").read_text())
    assert upgraded["version"] == 2
    assert isinstance(upgraded["files"], dict)
    assert isinstance(upgraded["stats"], list)


def test_legacy_ignored_tree_cannot_restore_through_symlink(tmp_path: Path) -> None:
    src, root, store = _make(tmp_path)
    store.snapshot(src, "seed")
    seed = store._load_manifest("seed")
    assert seed is not None
    sha = seed["files"]["SKILL.md"]
    (root / "manifests" / "legacy.json").write_text(
        json.dumps(
            {
                "files": {"node_modules/pkg/a.txt": sha},
                "dirs": ["node_modules", "node_modules/pkg"],
                "modes": {},
            }
        ),
        encoding="utf-8",
    )

    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "a.txt").write_text("outside-original", encoding="utf-8")
    (src / "node_modules").mkdir()
    (src / "node_modules" / "pkg").symlink_to(outside, target_is_directory=True)

    assert store.restore(src, ["legacy"]) is True
    assert (outside / "a.txt").read_text(encoding="utf-8") == "outside-original"
