"""Content-addressed snapshots of a small directory subtree (skill_data/).

Layout under ``snapshots_root``::

    blobs/<sha256>        # file content, written once across all checkpoints
    manifests/<key>.json  # {relpath: sha256} captured for one checkpoint

Each checkpoint snapshots the whole subtree, but unchanged files reuse their
blob, so the per-turn cost is one tiny manifest plus only the blobs that
actually changed. The caller gates on the feature flag + solution_id; this
class is flag-agnostic.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
from collections.abc import Iterable, Sequence
from pathlib import Path

# Manifest filenames are derived from checkpoint ids (8 hex chars) or the root
# sentinel; sanitise anyway so an unexpected key can never escape the dir.
_UNSAFE_KEY_RE = re.compile(r"[^A-Za-z0-9._-]")

_READ_CHUNK = 1 << 16

# Build/junk artifacts that should never be snapshotted (auto-regenerated).
_IGNORE_DIR_NAMES = {"__pycache__"}
_IGNORE_SUFFIXES = (".pyc", ".pyo")


def _is_ignored(rel: str) -> bool:
    parts = rel.split("/")
    if any(part in _IGNORE_DIR_NAMES for part in parts):
        return True
    return rel.endswith(_IGNORE_SUFFIXES)


class FileSnapshotCorruptError(RuntimeError):
    """A manifest references a blob that is missing from the store."""


def _safe_key(key: str) -> str:
    return _UNSAFE_KEY_RE.sub("_", key)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(_READ_CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _new_temp(dest: Path, *, text: bool):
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


class FileSnapshotStore:
    def __init__(self, snapshots_root: Path) -> None:
        self._root = Path(snapshots_root)
        self._blobs = self._root / "blobs"
        self._manifests = self._root / "manifests"

    def _manifest_path(self, key: str) -> Path:
        return self._manifests / f"{_safe_key(key)}.json"

    def has_manifest(self, key: str) -> bool:
        return self._manifest_path(key).is_file()

    def prune_keys(self, keys: Iterable[str]) -> None:
        """Delete the manifests for ``keys`` (e.g. checkpoints removed by a
        linear truncate). Blobs are left for the session-delete sweep; dropping
        the manifest is enough to free the key for reuse and hide the snapshot.
        """
        for key in keys:
            self._manifest_path(key).unlink(missing_ok=True)

    # -- snapshot ------------------------------------------------------------
    def snapshot(self, source_dir: Path, key: str, *, overwrite: bool = False) -> bool:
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
        if not overwrite and self.has_manifest(key):
            return False
        source_dir = Path(source_dir)
        if source_dir.is_symlink():
            return False  # never follow a symlinked root out of the workspace
        files: dict[str, str] = {}
        dirs: list[str] = []
        modes: dict[str, int] = {}
        if source_dir.is_dir():
            for path in source_dir.rglob("*"):
                if path.is_symlink():
                    continue
                rel = path.relative_to(source_dir).as_posix()
                if _is_ignored(rel):
                    continue
                if path.is_dir():
                    dirs.append(rel)  # recorded so empty scaffold dirs survive
                elif path.is_file():
                    files[rel] = self._ingest_blob(path)
                    file_mode = path.stat().st_mode & 0o777
                    if file_mode & 0o111:  # preserve executable bits (e.g. scripts)
                        modes[rel] = file_mode
        self._write_manifest(key, files, dirs, modes)
        return True

    def _ingest_blob(self, path: Path) -> str:
        sha = _sha256_file(path)
        blob = self._blobs / sha
        if not blob.exists():
            _atomic_copy_file(path, blob)
        return sha

    # -- restore -------------------------------------------------------------
    def restore(self, source_dir: Path, keys: Sequence[str]) -> bool:
        """Reconcile ``source_dir`` to the first key in ``keys`` that has a manifest.

        Returns False (nothing restored) if none of the keys has a manifest.
        Walks ``keys`` so the caller can pass a nearest-ancestor chain.
        """
        manifest: dict | None = None
        for key in keys:
            manifest = self._load_manifest(key)
            if manifest is not None:
                break
        if manifest is None:
            return False
        files: dict[str, str] = manifest["files"]
        dirs: list[str] = manifest["dirs"]
        modes: dict[str, int] = manifest["modes"]

        # Validate every referenced blob exists BEFORE mutating anything, so a
        # missing/corrupt blob can never leave skill_data/ half-restored.
        missing = sorted({sha for sha in files.values() if not (self._blobs / sha).is_file()})
        if missing:
            raise FileSnapshotCorruptError(
                f"snapshot references {len(missing)} missing blob(s); refusing to restore"
            )

        source_dir = Path(source_dir)
        if source_dir.is_symlink():
            # A symlinked skill_data root would let delete/write escape the
            # session workspace through the link target — refuse outright.
            raise FileSnapshotCorruptError(
                "skill_data root is a symlink; refusing to restore through it"
            )
        source_dir.mkdir(parents=True, exist_ok=True)
        wanted_files = set(files)
        wanted_dirs = set(dirs)

        # 1. Delete files that should not exist at this checkpoint (leave ignored
        # build junk like __pycache__ alone — it's not tracked).
        for path in source_dir.rglob("*"):
            if not (path.is_symlink() or path.is_file()):
                continue
            rel = path.relative_to(source_dir).as_posix()
            if _is_ignored(rel):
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
        for path in sorted(
            source_dir.rglob("*"), key=lambda p: len(p.parts), reverse=True
        ):
            if not path.is_dir() or path.is_symlink():
                continue
            rel = path.relative_to(source_dir).as_posix()
            if rel in wanted_dirs or _is_ignored(rel):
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
            return {"files": files, "dirs": dirs, "modes": modes}
        # Legacy flat {relpath: hash} manifest (pre-dirs format).
        return {"files": {str(k): str(v) for k, v in data.items()}, "dirs": [], "modes": {}}

    def _write_manifest(
        self, key: str, files: dict[str, str], dirs: list[str], modes: dict[str, int]
    ) -> None:
        payload = json.dumps(
            {"files": files, "dirs": sorted(dirs), "modes": modes},
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        _atomic_write_text(self._manifest_path(key), payload)
