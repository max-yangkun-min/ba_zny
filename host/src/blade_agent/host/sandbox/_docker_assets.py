"""Skip re-uploading a sandbox binary the container already holds.

Five platform binaries get pushed into every sandbox: the ``blade`` CLI
(12.7 MB), ``browserd`` (6.8 MB), ``appmirrord`` (6.1 MB), ``computer``
(6.1 MB) and the ``chrome`` script (130 KB) -- 31.8 MB in total. All of them
were pushed unconditionally, on container creation *and* on every reuse.

Reuse is the common case, and it was paying full price. The "already done"
caches (``DockerSandboxProvider._containers``,
``_daemon_ready_containers``) live on the provider, and a provider is built
per session, while a persistent container is shared per ``(user, type)``. The
cache is therefore cold for every new session even though the container has
been running for hours, so each new session re-uploaded all 31.8 MB into a
container that already had it.

What the skip is allowed to trust
---------------------------------

**The bytes and modes in the container, read on demand -- never a marker the
container wrote down.**

``browserd`` and ``appmirrord`` used to drop a ``.sha256`` marker next to their
binary and read it back to decide whether to restart the process. Reusing that
marker to decide whether to *upload* would have been cheaper (19.8 ms vs
59.8 ms measured over five runs) and wrong: the marker lives inside the sandbox,
where the agent has root. Anything able to overwrite ``/usr/local/bin/blade``
can write a matching marker beside it, and the host would then never push the
real binary again.

That is not hypothetical persistence. A persistent container is shared by all
of one user's sessions, so a session compromised through injected web content
could pin a tampered ``blade`` and have it observe every later session of the
same user. The unconditional upload this module replaces happened to repair
that at every session start; re-reading the real state keeps the repair while
still skipping the 31.8 MB.

Mode travels with the digest for the same reason, and it costs nothing extra
(59.8 ms vs 58.6 ms for the digest alone -- one ``exec`` either way). A
``chmod -x /usr/local/bin/blade`` leaves the bytes identical, so a digest-only
check would skip forever and leave the platform CLI unusable with nothing to
point at.

So the check is integrity against the host's copy, and the repair is automatic:
state that does not match what the host holds is overwritten with what the host
holds, and (for the two daemons) the stale process is restarted. It is **not**
authenticity -- nothing here verifies a signature, and a tampered *host* copy
would be published as-is. Signing these artifacts at build time is a separate
piece of work; this module is not a substitute for it.

Every failure falls through to a normal upload: a missing file, an unreadable
one, a container that cannot exec. Fresh containers, image upgrades and rebuilt
host binaries all look like that too.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import tarfile
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from ._docker_stats import docker_operation_source
from ._docker_threads import docker_to_thread

logger = logging.getLogger(__name__)

#: How many asset archives may be built and uploaded at once.
#:
#: An archive is materialized as one ``bytes`` object and held until
#: ``put_archive`` returns, so the peak is roughly twice the payload per upload
#: in flight -- about 64 MB for the full set. Uploads are the rare path (a fresh
#: container, or the first session of each user after an image upgrade), but that
#: upgrade herd is exactly when many of them land together: unbounded, 64 Docker
#: threads could each hold their own copy and take the worker well past a
#: gigabyte.
#:
#: Four keeps the peak near 250 MB while still overlapping the socket writes.
#: The herd pays some queueing -- 64 waiting uploads at ~200 ms each means about
#: three seconds for the last one -- which is the right trade against an OOM.
#: If that ever becomes the binding constraint, stream the tar from a spooled
#: temporary file instead of buffering it; ``put_archive`` accepts a file object.
#:
#: **Awaited on the event loop, never inside a pool thread.** The first version
#: took a ``threading.Semaphore`` from within the worker that was already
#: running on the Docker pool, so sixty of sixty-four Docker threads would sit
#: parked in ``acquire()`` during an upgrade herd -- container starts, readiness
#: probes and command execution all queued behind uploads that were not even
#: running yet. Queueing on the loop costs a coroutine instead of a thread.
_MAX_CONCURRENT_UPLOADS = 4
_upload_slots = asyncio.Semaphore(_MAX_CONCURRENT_UPLOADS)

#: Bytes per read while hashing. Hashing used to slurp whole files, which is
#: fine for one caller and not for sixty-four: a cold cache under the
#: concurrency this change targets could have had every Docker-pool thread
#: holding its own 12.7 MB copy of ``blade`` at once. Streaming caps that at
#: one chunk per thread whatever the file size or the concurrency.
_READ_CHUNK_BYTES = 1 << 20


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


@dataclass(frozen=True, slots=True)
class InjectionOutcome:
    """What one injection decided, and what it saw before deciding.

    The two daemons need more than "did it upload": ``browserd`` and
    ``appmirrord`` restart their process when the binary's bytes changed, and
    that judgment wants the same probe this call already made. Returning it
    keeps them on this path instead of running a second probe of their own --
    which is how they drifted into a parallel implementation and missed the
    mode check and the upload bound twice in a row.
    """

    uploaded: bool
    expected: Mapping[str, FileState]
    present: Mapping[str, FileState]

    def digest(self, path: str) -> str:
        """Host-side digest for ``path`` -- what the container holds now."""
        return self.expected[path].digest

    def previous_digest(self, path: str) -> str | None:
        """Digest the container held *before* this call; ``None`` if absent."""
        state = self.present.get(path)
        return state.digest if state is not None else None


#: ``(resolved path, size, mtime_ns) -> sha256``.
#:
#: Only the *host* side is cached. The container side is re-read every time --
#: caching it would reintroduce exactly the trust this module refuses to place
#: in a marker file.
#:
#: Keying on size and mtime is what makes a rebuilt binary or a freshly mounted
#: ``dist/`` invalidate on its own; a plain path key would happily serve the old
#: digest and suppress the upload that carries the fix.
_digest_cache: dict[tuple[str, int, int], str] = {}
#: One lock per key being hashed right now, so concurrent misses on the same
#: file wait for the first hash instead of each repeating it. Different assets
#: still hash in parallel -- the lock is per key, not global.
_digest_inflight: dict[tuple[str, int, int], threading.Lock] = {}
_digest_cache_lock = threading.Lock()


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


def build_asset_archive(assets: Sequence[SandboxAsset]) -> bytes:
    """Tar the assets for ``put_archive``."""
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as tar:
        for asset in assets:
            info = tarfile.TarInfo(asset.name)
            info.size = asset.source.stat().st_size
            info.mode = asset.mode
            # Streamed rather than read whole: this runs on the Docker pool, and
            # one buffered copy per concurrent upload adds up fast.
            with asset.source.open("rb") as handle:
                tar.addfile(info, handle)
    archive.seek(0)
    return archive.getvalue()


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
        "printf '%s %s %s\\n' \"$(stat -c %a \"$f\")\" "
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


async def container_file_states(
    container: Any,
    to_thread: Any,
    *,
    paths: Sequence[str],
    operation: str,
) -> dict[str, FileState]:
    """What the container actually holds, per absolute path.

    Paths that are missing or unreadable are simply absent from the result,
    which every caller reads as "upload it".
    """
    if not paths:
        return {}
    try:
        with docker_operation_source("containers.exec_run", operation):
            result = await to_thread(
                container.exec_run,
                cmd=["sh", "-lc", _probe_command(paths)],
                detach=False,
            )
    except Exception:
        logger.debug("容器内文件状态读取失败，按需重新注入", exc_info=True)
        return {}
    return _parse_probe(getattr(result, "output", b"") or b"")


async def container_file_digest(
    container: Any,
    to_thread: Any,
    *,
    path: str,
    operation: str,
) -> str | None:
    """Digest of one file in the container; ``None`` when it cannot be read."""
    states = await container_file_states(
        container, to_thread, paths=[path], operation=operation
    )
    state = states.get(path)
    return state.digest if state is not None else None


async def put_assets_if_changed(
    container: Any,
    to_thread: Any = None,
    *,
    assets: Sequence[SandboxAsset],
    dest: str,
    read_operation: str,
    put_operation: str,
    label: str,
) -> InjectionOutcome:
    """Upload ``assets`` unless the container already holds this exact state."""
    call = to_thread if to_thread is not None else docker_to_thread
    expected = await call(_expected_states, dest, assets)
    present = await container_file_states(
        container,
        call,
        paths=sorted(expected),
        operation=read_operation,
    )
    if present == expected:
        logger.debug("%s 与容器内一致，跳过注入", label)
        return InjectionOutcome(uploaded=False, expected=expected, present=present)

    def _build_and_send() -> None:
        archive_data = build_asset_archive(assets)
        with docker_operation_source("containers.put_archive", put_operation):
            container.put_archive(dest, archive_data)

    # 名额在事件循环上等，拿到了才占线程；圈住「构建 + 上传」整段，只圈构建的话
    # 缓冲区仍然活到 put_archive 返回，峰值不受任何约束。
    async with _upload_slots:
        await call(_build_and_send)
    logger.info(
        "已安装 %s 到沙盒: %s",
        label,
        ", ".join(str(asset.source) for asset in assets),
    )
    return InjectionOutcome(uploaded=True, expected=expected, present=present)


def _expected_states(dest: str, assets: Sequence[SandboxAsset]) -> dict[str, FileState]:
    base = dest.rstrip("/")
    return {
        f"{base}/{asset.name}": FileState(
            digest=host_asset_digest(asset.source), mode=asset.mode & 0o7777
        )
        for asset in assets
    }
