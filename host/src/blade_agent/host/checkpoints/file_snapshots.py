"""Content-addressed snapshots of a small directory subtree (skill_data/).

Layout under ``snapshots_root``::

    blobs/<sha256>        # file content, written once across all checkpoints
    manifests/<key>.json  # tracked files and metadata for one checkpoint

Each checkpoint records the whole tracked subtree, but unchanged files reuse
their ancestor hashes without being read again. The caller gates on the feature
flag + solution_id; this class is flag-agnostic.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
import threading
import weakref
from collections.abc import Iterable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

# Manifest filenames are derived from checkpoint ids (8 hex chars) or the root
# sentinel; sanitise anyway so an unexpected key can never escape the dir.
_UNSAFE_KEY_RE = re.compile(r"[^A-Za-z0-9._-]")

_READ_CHUNK = 1 << 16
_PARALLEL_INGEST_MIN_FILES = 32
_MAX_INGEST_WORKERS = 16
_STAGED_BLOB_BATCH_SIZE = 128
_RACY_STAT_WINDOW_NS = 1_000_000_000

# Build/dependency artifacts that should never be snapshotted (auto-regenerated).
# These names are pruned from os.walk *before* descent; merely filtering the
# yielded paths would still pay the cost of traversing a huge node_modules tree.
_IGNORE_DIR_NAMES = {
    ".blade",
    ".cache",
    ".git",
    ".mypy_cache",
    ".next",
    ".nuxt",
    ".pytest_cache",
    ".ruff_cache",
    ".venv",
    "__pycache__",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "target",
    "venv",
}
_IGNORE_SUFFIXES = (".pyc", ".pyo")

_STORE_LOCKS: weakref.WeakValueDictionary[str, threading.RLock] = (
    weakref.WeakValueDictionary()
)
_STORE_LOCKS_GUARD = threading.Lock()


def _is_ignored_dir(rel: str) -> bool:
    parts = rel.split("/")
    return any(part in _IGNORE_DIR_NAMES for part in parts)


def _is_ignored_file(rel: str) -> bool:
    parts = rel.split("/")
    return any(part in _IGNORE_DIR_NAMES for part in parts[:-1]) or rel.endswith(
        _IGNORE_SUFFIXES
    )


class FileSnapshotCorruptError(RuntimeError):
    """A manifest references a blob that is missing from the store."""


@dataclass(slots=True)
class _StagedBlob:
    sha: str
    signature: list[int]
    file_mode: int
    temp_path: Path | None


def _safe_key(key: str) -> str:
    return _UNSAFE_KEY_RE.sub("_", key)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(_READ_CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _stat_signature(stat_result: os.stat_result) -> list[int]:
    """Cheap content-reuse signature.

    ctime closes the common same-size/same-mtime rewrite hole while remaining
    cheap to obtain alongside the directory walk.
    """

    return [
        int(stat_result.st_size),
        int(stat_result.st_mtime_ns),
        int(stat_result.st_ctime_ns),
    ]


def _stat_signature_is_reusable(
    signature: list[int], manifest_mtime_ns: int | None
) -> bool:
    """Reject metadata captured too close to its manifest ("racy stat").

    Some Linux/overlay filesystems can report the same mtime and ctime for two
    same-sized writes in one clock tick. A recently captured signature is
    therefore only a cache hint: hash it once more and refresh the manifest.
    """

    if manifest_mtime_ns is None or len(signature) != 3:
        return False
    newest_file_change_ns = max(signature[1], signature[2])
    return newest_file_change_ns + _RACY_STAT_WINDOW_NS < manifest_mtime_ns


def _lock_for(root: Path) -> threading.RLock:
    key = str(root.resolve(strict=False))
    with _STORE_LOCKS_GUARD:
        lock = _STORE_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _STORE_LOCKS[key] = lock
        return lock


def _new_temp(dest: Path, *, text: bool, create_parent: bool = True):
    if create_parent:
        dest.parent.mkdir(parents=True, exist_ok=True)
    return tempfile.NamedTemporaryFile(
        mode="w" if text else "wb",
        encoding="utf-8" if text else None,
        dir=dest.parent,
        prefix=f".{dest.name}.",
        suffix=".tmp",
        delete=False,
    )


def _finish_temp(tmp_path: Path, dest: Path) -> None:
    os.replace(tmp_path, dest)


def _atomic_write_text(dest: Path, payload: str) -> None:
    tmp_path: Path | None = None
    try:
        with _new_temp(dest, text=True) as tmp:
            tmp_path = Path(tmp.name)
            tmp.write(payload)
            tmp.flush()
            os.fsync(tmp.fileno())
        _finish_temp(tmp_path, dest)
    except Exception:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def _atomic_copy_file(src: Path, dest: Path) -> None:
    tmp_path: Path | None = None
    try:
        with _new_temp(dest, text=False) as tmp, src.open("rb") as source:
            tmp_path = Path(tmp.name)
            shutil.copyfileobj(source, tmp)
            tmp.flush()
            os.fsync(tmp.fileno())
        _finish_temp(tmp_path, dest)
    except Exception:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def _fsync_staged_file(path: Path) -> None:
    with path.open("rb") as staged:
        os.fsync(staged.fileno())


class FileSnapshotStore:
    def __init__(self, snapshots_root: Path) -> None:
        self._root = Path(snapshots_root)
        self._blobs = self._root / "blobs"
        self._manifests = self._root / "manifests"
        self._lock = _lock_for(self._root)

    def _manifest_path(self, key: str) -> Path:
        return self._manifests / f"{_safe_key(key)}.json"

    def has_manifest(self, key: str) -> bool:
        return self._manifest_path(key).is_file()

    def prune_keys(self, keys: Iterable[str]) -> None:
        """Delete abandoned manifests and blobs no remaining manifest references."""

        with self._lock:
            removed = False
            for key in keys:
                path = self._manifest_path(key)
                if path.exists():
                    path.unlink(missing_ok=True)
                    removed = True
            if removed:
                self._gc_unreferenced_blobs()

    # -- snapshot ------------------------------------------------------------
    def snapshot(
        self,
        source_dir: Path,
        key: str,
        *,
        overwrite: bool = False,
        base_keys: Sequence[str] = (),
    ) -> bool:
        """Capture ``source_dir`` under ``key``; return True if a manifest was written.

        Write-once per key by default: a key is a conversation tip, whose file
        state is immutable, so an existing manifest is never overwritten (which
        would corrupt a historical checkpoint after a background edit). The early
        existence check also makes the redundant turn-start trigger near-free —
        it skips walking/hashing entirely when the key is already captured.

        ``overwrite=True`` re-captures the key even if a manifest exists. Used
        after a files-only restore, where the current tip's on-disk files have
        deliberately changed and must be re-recorded so continuing from that tip
        rewinds to what the user actually continued from. A missing source dir
        yields an empty manifest.
        """
        with self._lock:
            if not overwrite and self.has_manifest(key):
                return False
            return self._snapshot_locked(
                Path(source_dir),
                key,
                overwrite=overwrite,
                base_keys=base_keys,
            )

    def _snapshot_locked(
        self,
        source_dir: Path,
        key: str,
        *,
        overwrite: bool,
        base_keys: Sequence[str],
    ) -> bool:
        if source_dir.is_symlink():
            return False  # never follow a symlinked root out of the workspace

        base_manifest: dict | None = None
        base_path: Path | None = None
        base_manifest_mtime_ns: int | None = None
        seen_keys: set[str] = set()
        for candidate in (key, *base_keys):
            if candidate in seen_keys:
                continue
            seen_keys.add(candidate)
            candidate_manifest = self._load_manifest(candidate)
            if candidate_manifest is not None:
                base_manifest = candidate_manifest
                base_path = self._manifest_path(candidate)
                try:
                    base_manifest_mtime_ns = base_path.stat().st_mtime_ns
                except OSError:
                    base_manifest_mtime_ns = None
                break
        base_files: dict[str, str] = (
            base_manifest["files"] if base_manifest is not None else {}
        )
        base_stats: dict[str, list[int]] = (
            base_manifest["stats"] if base_manifest is not None else {}
        )

        files: dict[str, str] = {}
        dirs: list[str] = []
        modes: dict[str, int] = {}
        stats: dict[str, list[int]] = {}
        pending_files: list[tuple[str, Path]] = []
        verified_racy_stats = False
        if source_dir.is_dir():
            for root, dir_names, file_names in os.walk(
                source_dir, topdown=True, followlinks=False
            ):
                root_path = Path(root)
                root_rel = root_path.relative_to(source_dir).as_posix()
                rel_prefix = "" if root_rel == "." else f"{root_rel}/"
                tracked_dir_names: list[str] = []
                for name in dir_names:
                    path = root_path / name
                    rel = f"{rel_prefix}{name}"
                    if path.is_symlink() or _is_ignored_dir(rel):
                        continue
                    tracked_dir_names.append(name)
                    dirs.append(rel)  # empty scaffold dirs must survive restore
                dir_names[:] = tracked_dir_names

                for name in file_names:
                    path = root_path / name
                    rel = f"{rel_prefix}{name}"
                    if _is_ignored_file(rel):
                        continue
                    try:
                        stat_result = path.lstat()
                    except OSError:
                        continue
                    if stat.S_ISLNK(stat_result.st_mode) or not stat.S_ISREG(
                        stat_result.st_mode
                    ):
                        continue
                    signature = _stat_signature(stat_result)
                    stat_matches = base_stats.get(rel) == signature
                    reusable_blob = (
                        rel in base_files
                        and (self._blobs / base_files[rel]).is_file()
                    )
                    if (
                        stat_matches
                        and reusable_blob
                        and _stat_signature_is_reusable(
                            signature, base_manifest_mtime_ns
                        )
                    ):
                        sha = base_files[rel]
                        file_mode = stat_result.st_mode & 0o777
                    else:
                        if stat_matches and reusable_blob:
                            verified_racy_stats = True
                        pending_files.append((rel, path))
                        continue
                    self._record_file(files, stats, modes, rel, sha, signature, file_mode)

        if pending_files:
            self._blobs.mkdir(parents=True, exist_ok=True)
        if len(pending_files) < _PARALLEL_INGEST_MIN_FILES:
            for rel, path in pending_files:
                sha, signature, file_mode = self._ingest_blob(path)
                self._record_file(files, stats, modes, rel, sha, signature, file_mode)
        else:
            self._ingest_many(pending_files, files, stats, modes)

        dirs.sort()
        state = {
            "files": files,
            "dirs": dirs,
            "modes": modes,
            "stats": stats,
        }
        state_matches_base = base_manifest is not None and all(
            state[field] == base_manifest[field]
            for field in ("files", "dirs", "modes", "stats")
        )
        if state_matches_base and base_path is not None:
            manifest_path = self._manifest_path(key)
            if verified_racy_stats:
                # Do not hard-link the old manifest: a fresh mtime marks these
                # reverified signatures safe for the next incremental snapshot.
                self._write_manifest(key, files, dirs, modes, stats)
                return True
            if manifest_path == base_path:
                return False
            self._reuse_manifest(base_path, manifest_path)
            return True

        self._write_manifest(key, files, dirs, modes, stats)
        return True

    @staticmethod
    def _record_file(
        files: dict[str, str],
        stats: dict[str, list[int]],
        modes: dict[str, int],
        rel: str,
        sha: str,
        signature: list[int],
        file_mode: int,
    ) -> None:
        files[rel] = sha
        stats[rel] = signature
        if file_mode & 0o111:
            modes[rel] = file_mode

    def _ingest_many(
        self,
        pending_files: list[tuple[str, Path]],
        files: dict[str, str],
        stats: dict[str, list[int]],
        modes: dict[str, int],
    ) -> None:
        """Stage in small batches, then fsync each batch with bounded concurrency."""

        worker_count = min(_MAX_INGEST_WORKERS, len(pending_files))
        with ThreadPoolExecutor(
            max_workers=worker_count,
            thread_name_prefix="checkpoint-blob",
        ) as executor:
            for offset in range(0, len(pending_files), _STAGED_BLOB_BATCH_SIZE):
                batch = pending_files[offset : offset + _STAGED_BLOB_BATCH_SIZE]
                captured: list[tuple[str, _StagedBlob]] = []
                staged_by_sha: dict[str, Path] = {}
                try:
                    for rel, path in batch:
                        staged = self._stage_blob(path)
                        if staged.temp_path is not None:
                            duplicate = staged_by_sha.get(staged.sha)
                            if duplicate is None:
                                staged_by_sha[staged.sha] = staged.temp_path
                            else:
                                staged.temp_path.unlink(missing_ok=True)
                                staged.temp_path = None
                        captured.append((rel, staged))

                    # Each temp must be durable before its content hash can be
                    # installed and later referenced by the manifest. Waiting
                    # for every submitted future before cleanup also keeps the
                    # failure path safe on filesystems that cannot unlink an
                    # open file.
                    futures = [
                        executor.submit(_fsync_staged_file, path)
                        for path in staged_by_sha.values()
                    ]
                    first_error: BaseException | None = None
                    for future in futures:
                        try:
                            future.result()
                        except BaseException as exc:
                            if first_error is None:
                                first_error = exc
                    if first_error is not None:
                        raise first_error

                    for sha, temp_path in staged_by_sha.items():
                        blob = self._blobs / sha
                        if blob.exists():
                            temp_path.unlink(missing_ok=True)
                        else:
                            _finish_temp(temp_path, blob)
                except BaseException:
                    for temp_path in staged_by_sha.values():
                        temp_path.unlink(missing_ok=True)
                    raise

                for rel, staged in captured:
                    self._record_file(
                        files,
                        stats,
                        modes,
                        rel,
                        staged.sha,
                        staged.signature,
                        staged.file_mode,
                    )

    def _ingest_blob(self, path: Path) -> tuple[str, list[int], int]:
        """Hash and stage a changed file from one read, retrying concurrent writes."""

        staged = self._capture_blob(path, defer_install=False)
        return staged.sha, staged.signature, staged.file_mode

    def _stage_blob(self, path: Path) -> _StagedBlob:
        return self._capture_blob(path, defer_install=True)

    def _capture_blob(self, path: Path, *, defer_install: bool) -> _StagedBlob:
        for _attempt in range(3):
            tmp_path: Path | None = None
            try:
                digest = hashlib.sha256()
                with (
                    _new_temp(
                        self._blobs / "blob",
                        text=False,
                        create_parent=False,
                    ) as tmp,
                    os.fdopen(
                        os.open(
                            path,
                            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0),
                        ),
                        "rb",
                    ) as source,
                ):
                    tmp_path = Path(tmp.name)
                    before = os.fstat(source.fileno())
                    for chunk in iter(lambda: source.read(_READ_CHUNK), b""):
                        digest.update(chunk)
                        tmp.write(chunk)
                    after = os.fstat(source.fileno())
                    current = path.lstat()
                    stable = (
                        _stat_signature(before) == _stat_signature(after)
                        and _stat_signature(after) == _stat_signature(current)
                        and before.st_dev == current.st_dev
                        and before.st_ino == current.st_ino
                    )
                    if stable:
                        tmp.flush()
                        sha = digest.hexdigest()
                        blob = self._blobs / sha
                        blob_existed = blob.exists()
                        if not blob_existed and not defer_install:
                            # Keep the durability guarantee, but avoid closing
                            # and reopening every staged file solely to fsync it.
                            os.fsync(tmp.fileno())
                if not stable:
                    tmp_path.unlink(missing_ok=True)
                    continue
                if blob_existed:
                    tmp_path.unlink(missing_ok=True)
                    tmp_path = None
                elif not defer_install:
                    _finish_temp(tmp_path, blob)
                    tmp_path = None
                return _StagedBlob(
                    sha=sha,
                    signature=_stat_signature(after),
                    file_mode=after.st_mode & 0o777,
                    temp_path=tmp_path,
                )
            except Exception:
                if tmp_path is not None and tmp_path.exists():
                    tmp_path.unlink(missing_ok=True)
                raise
        raise OSError(f"file changed repeatedly while snapshotting: {path}")

    # -- restore -------------------------------------------------------------
    def restore(self, source_dir: Path, keys: Sequence[str]) -> bool:
        """Reconcile ``source_dir`` to the first key in ``keys`` that has a manifest.

        Returns False (nothing restored) if none of the keys has a manifest.
        Walks ``keys`` so the caller can pass a nearest-ancestor chain.
        """
        with self._lock:
            return self._restore_locked(Path(source_dir), keys)

    def _restore_locked(self, source_dir: Path, keys: Sequence[str]) -> bool:
        manifest: dict | None = None
        for key in keys:
            manifest = self._load_manifest(key)
            if manifest is not None:
                break
        if manifest is None:
            return False
        # Older manifests may include dependency/build trees that are no longer
        # checkpoint-owned. Ignore them during restore as well as new snapshots:
        # besides avoiding expensive generated data, this prevents a symlink
        # hidden inside an ignored tree from redirecting writes outside the
        # workspace.
        files: dict[str, str] = {
            rel: sha
            for rel, sha in manifest["files"].items()
            if not _is_ignored_file(rel)
        }
        dirs: list[str] = [
            rel for rel in manifest["dirs"] if not _is_ignored_dir(rel)
        ]
        modes: dict[str, int] = {
            rel: mode for rel, mode in manifest["modes"].items() if rel in files
        }

        # Validate every referenced blob exists BEFORE mutating anything, so a
        # missing/corrupt blob can never leave skill_data/ half-restored.
        missing = sorted(
            {sha for sha in files.values() if not (self._blobs / sha).is_file()}
        )
        if missing:
            raise FileSnapshotCorruptError(
                f"snapshot references {len(missing)} missing blob(s); refusing to restore"
            )

        if source_dir.is_symlink():
            # A symlinked skill_data root would let delete/write escape the
            # session workspace through the link target — refuse outright.
            raise FileSnapshotCorruptError(
                "skill_data root is a symlink; refusing to restore through it"
            )
        source_dir.mkdir(parents=True, exist_ok=True)
        wanted_files = set(files)
        wanted_dirs = set(dirs)

        # 1. Delete files that should not exist at this checkpoint. Ignored
        # dependency/build trees are pruned before descent and left untouched.
        tracked_dirs: list[tuple[Path, str]] = []
        for root, dir_names, file_names in os.walk(
            source_dir, topdown=True, followlinks=False
        ):
            root_path = Path(root)
            retained_dir_names: list[str] = []
            for name in dir_names:
                path = root_path / name
                rel = path.relative_to(source_dir).as_posix()
                if path.is_symlink():
                    if not _is_ignored_dir(rel) and rel not in wanted_files:
                        path.unlink(missing_ok=True)
                    continue
                if _is_ignored_dir(rel):
                    continue
                retained_dir_names.append(name)
                tracked_dirs.append((path, rel))
            dir_names[:] = retained_dir_names
            for name in file_names:
                path = root_path / name
                rel = path.relative_to(source_dir).as_posix()
                if _is_ignored_file(rel):
                    continue
                if rel not in wanted_files:
                    path.unlink(missing_ok=True)

        # 2. Recreate recorded directories (incl. empty scaffold dirs).
        for rel in dirs:
            (source_dir / rel).mkdir(parents=True, exist_ok=True)

        # 3. Restore wanted files, writing only when content differs.
        for rel, sha in files.items():
            dest = source_dir / rel
            if dest.is_dir() and not dest.is_symlink():
                shutil.rmtree(dest)  # a directory sits where a file is wanted
            elif dest.is_file() and not dest.is_symlink() and _sha256_file(dest) == sha:
                continue
            _atomic_copy_file(self._blobs / sha, dest)

        # 3b. Normalize executable bits for every tracked file, both ways:
        # _atomic_copy_file drops the source mode, and a file may have gained or
        # lost +x since the snapshot (and an unchanged file skips the copy above).
        # Files recorded executable get their mode; the rest have +x cleared.
        for rel in files:
            dest = source_dir / rel
            if not dest.is_file() or dest.is_symlink():
                continue
            current = dest.stat().st_mode & 0o777
            desired = (modes[rel] & 0o777) if rel in modes else (current & ~0o111)
            if desired != current:
                try:
                    os.chmod(dest, desired)
                except OSError:
                    pass

        # 4. Prune dirs that should not exist (empty + not recorded), deepest
        # first. Recorded dirs (incl. empty ones) and ignored dirs are kept.
        for path, rel in reversed(tracked_dirs):
            if rel in wanted_dirs:
                continue
            try:
                path.rmdir()
            except OSError:
                pass  # not empty — keep it
        return True

    # -- manifest io ---------------------------------------------------------
    def _load_manifest(self, key: str) -> dict | None:
        path = self._manifest_path(key)
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return self._normalize_manifest(data)

    @staticmethod
    def _normalize_manifest(data: object) -> dict | None:
        if not isinstance(data, dict):
            return None
        raw_files = data.get("files")
        if isinstance(raw_files, dict):
            files = {str(k): str(v) for k, v in raw_files.items()}
            dirs = [str(d) for d in data.get("dirs", []) if isinstance(d, str)]
            raw_modes = data.get("modes", {})
            modes = (
                {str(k): int(v) for k, v in raw_modes.items() if isinstance(v, int)}
                if isinstance(raw_modes, dict)
                else {}
            )
            raw_stats = data.get("stats", {})
            stats: dict[str, list[int]] = {}
            if isinstance(raw_stats, dict):
                for rel, signature in raw_stats.items():
                    if (
                        isinstance(signature, list)
                        and len(signature) == 3
                        and all(isinstance(value, int) for value in signature)
                    ):
                        stats[str(rel)] = [int(value) for value in signature]
            elif isinstance(raw_stats, list) and len(raw_stats) == len(files):
                for rel, signature in zip(files, raw_stats, strict=True):
                    if (
                        isinstance(signature, list)
                        and len(signature) == 3
                        and all(isinstance(value, int) for value in signature)
                    ):
                        stats[rel] = [int(value) for value in signature]
            return {
                "files": files,
                "dirs": sorted(dirs),
                "modes": modes,
                "stats": stats,
            }
        # Legacy flat {relpath: hash} manifest (pre-dirs format).
        return {
            "files": {str(k): str(v) for k, v in data.items()},
            "dirs": [],
            "modes": {},
            "stats": {},
        }

    def _write_manifest(
        self,
        key: str,
        files: dict[str, str],
        dirs: list[str],
        modes: dict[str, int],
        stats: dict[str, list[int]],
    ) -> None:
        ordered_files = dict(sorted(files.items()))
        payload = json.dumps(
            {
                "version": 2,
                # Keep the v1 fields so a test deployment can be rolled back to
                # an older image without making newly written checkpoints unreadable.
                "files": ordered_files,
                "dirs": sorted(dirs),
                "modes": modes,
                # Signatures align with the insertion order of ``files`` to
                # avoid repeating every relative path a second time.
                "stats": [stats[rel] for rel in ordered_files],
            },
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        _atomic_write_text(self._manifest_path(key), payload)

    @staticmethod
    def _reuse_manifest(source: Path, dest: Path) -> None:
        """Atomically establish ``dest`` as a physical alias of ``source``."""

        dest.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            dir=dest.parent,
            prefix=f".{dest.name}.",
            suffix=".tmp",
        )
        os.close(fd)
        tmp_path = Path(tmp_name)
        tmp_path.unlink(missing_ok=True)
        try:
            os.link(source, tmp_path)
            os.replace(tmp_path, dest)
        except OSError:
            tmp_path.unlink(missing_ok=True)
            _atomic_copy_file(source, dest)

    def _gc_unreferenced_blobs(self) -> None:
        if not self._blobs.is_dir():
            return
        reachable: set[str] = set()
        seen_inodes: set[tuple[int, int]] = set()
        if self._manifests.is_dir():
            for path in self._manifests.glob("*.json"):
                try:
                    stat_result = path.stat()
                    inode = (int(stat_result.st_dev), int(stat_result.st_ino))
                    if inode in seen_inodes:
                        continue
                    seen_inodes.add(inode)
                    data = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    # A malformed surviving manifest may still reference blobs.
                    # Abort conservatively instead of risking data loss.
                    return
                manifest = self._normalize_manifest(data)
                if manifest is None:
                    return
                reachable.update(manifest["files"].values())
        for blob in self._blobs.iterdir():
            if (
                blob.is_file()
                and re.fullmatch(r"[0-9a-f]{64}", blob.name)
                and blob.name not in reachable
            ):
                blob.unlink(missing_ok=True)
