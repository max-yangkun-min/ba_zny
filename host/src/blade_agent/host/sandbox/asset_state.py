"""Content digests and file-state probes for BA business asset publication."""

from __future__ import annotations
import hashlib
import threading
from dataclasses import dataclass
from pathlib import Path
from collections.abc import Sequence

_READ_CHUNK_BYTES = 1 << 20
_digest_cache: dict[tuple[str, int, int], str] = {}
_digest_inflight: dict[tuple[str, int, int], threading.Lock] = {}
_digest_cache_lock = threading.Lock()


@dataclass(frozen=True, slots=True)
class SandboxAsset:
    """One file to place inside the container, as ``tar`` needs it."""

    name: str
    source: Path
    mode: int = 0o755


@dataclass(frozen=True, slots=True)
class FileState:
    """What the container currently holds for one path."""

    digest: str
    mode: int


def _stream_digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(_READ_CHUNK_BYTES):
            digest.update(chunk)
    return digest.hexdigest()


def host_asset_digest(path: Path) -> str:
    """sha256 of a host file, memoized on its path, size and mtime."""
    stat = path.stat()
    key = (str(path.resolve()), stat.st_size, stat.st_mtime_ns)
    with _digest_cache_lock:
        cached = _digest_cache.get(key)
        if cached is not None:
            return cached
        inflight = _digest_inflight.get(key)
        if inflight is None:
            inflight = threading.Lock()
            _digest_inflight[key] = inflight

    with inflight:
        with _digest_cache_lock:
            cached = _digest_cache.get(key)
        if cached is not None:
            return cached
        digest = _stream_digest(path)
        with _digest_cache_lock:
            _digest_cache[key] = digest
            _digest_inflight.pop(key, None)
        return digest


def _probe_command(paths: Sequence[str]) -> str:
    """Shell that prints ``<mode> <digest> <path>`` for each readable path.

    One line per file keeps parsing unambiguous, and ``continue`` on unreadable
    paths means a container holding only some of these files reports the ones it
    has instead of failing the whole probe.
    """
    quoted = " ".join(f"'{path}'" for path in paths)
    return (
        f"for f in {quoted}; do "
        '[ -r "$f" ] || continue; '
        'printf \'%s %s %s\\n\' "$(stat -c %a "$f")" '
        '"$(sha256sum "$f" | cut -c1-64)" "$f"; '
        "done"
    )


def _parse_probe(output: bytes) -> dict[str, FileState]:
    states: dict[str, FileState] = {}
    for raw in output.decode(errors="replace").splitlines():
        parts = raw.strip().split(" ", 2)
        if len(parts) != 3:
            continue
        mode_text, digest, path = parts
        if len(digest) != 64:
            continue
        try:
            mode = int(mode_text, 8)
        except ValueError:
            continue
        states[path] = FileState(digest=digest, mode=mode & 0o7777)
    return states
