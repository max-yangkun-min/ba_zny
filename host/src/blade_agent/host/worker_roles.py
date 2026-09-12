"""Single-point startup work and which worker owns it.

One container runs several uvicorn processes: the HTTP workers that serve
requests and, behind them, the daemon worker that holds daemon connections.
Every process builds its own ``Engine``, so every process reaches the startup
code that prepares shared state.

That is fine for state isolated per user or per session, and it is the reason
those paths need no coordination. It is not fine for the shared paths: a
workspace directory, a mount, a cache — anything keyed by nothing. Two workers
preparing the same shared path at once corrupt each other, which is exactly how
the builtin-skill mount failed: one worker deleted a skill tree while another
was still copying into it, the copy raised ``FileNotFoundError``, the worker
could not bind its port, and the entrypoint restarted the whole container in a
loop.

The rule, so the next shared path does not repeat this:

    **Work that prepares a path shared by every user belongs to one worker.**

This module names that worker and gives the others a way to wait for it.

How it works
------------

The entrypoint starts the daemon worker first and marks it with
``BLADE_AGENT_IS_DAEMON_WORKER=1``; the HTTP workers start after it and carry
``BLADE_AGENT_WORKER_ID`` instead. In a single-worker deployment neither
variable is set beyond the worker id, and there is nobody to coordinate with —
the lone worker both prepares and proceeds, exactly as before.

The owner runs the preparation and publishes a marker recording what it
produced. The others wait for that marker instead of preparing the same path a
second time. The marker carries the fingerprint of the prepared content, so a
worker that restarts into an already-published workspace reuses it rather than
rebuilding, and a changed source republishes.

Waiting is bounded. A worker that never sees a marker must not hang forever:
it falls back to doing the work itself and logs the timeout, because serving
correctly is more important than holding the rule. That fallback is the reason
this is a convention with a safety net rather than a hard gate.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import tempfile
import time
from collections.abc import Callable, Iterable
from pathlib import Path

logger = logging.getLogger(__name__)

# Set to "1" by the entrypoint on the daemon worker only.
_DAEMON_WORKER_ENV = "BLADE_AGENT_IS_DAEMON_WORKER"

# How long a non-owner waits for the owner's marker before preparing the shared
# path itself. The owner starts first, so in practice the marker appears within
# the ordinary startup time; this is a backstop, not a normal path.
#
# Must stay well below the entrypoint's readiness window, which is 120 polls of
# 0.5s -- 60 seconds -- before it kills every child and restarts the container.
# The wait happens synchronously during startup, so a worker that has not bound
# its port by then is killed long before this timeout could fire, and the
# fallback below would never run. Two preparations run in sequence, so the
# budget covers both.
DEFAULT_WAIT_SECONDS = 20.0
_POLL_SECONDS = 0.2

# Signals "the tree could not be read right now"; never equal to a real digest
# or to the empty value used when no fingerprint was requested.
_UNREADABLE_FINGERPRINT = "unreadable"


def unreadable_fingerprint() -> str:
    """The digest a tree reports when it cannot be read end to end.

    Shared so the helpers that compute fingerprints and the marker check that
    compares them cannot drift onto two different sentinels.
    """
    return _UNREADABLE_FINGERPRINT


def sources_fingerprint(sources: Iterable[Path]) -> str:
    """Digest of the inputs a single-point preparation would publish.

    Keyed on the sources rather than the published tree: the marker has to
    answer "would a rebuild produce something different", and only the inputs
    can answer that before the rebuild runs. Directory names are folded in so a
    rename registers even when the bytes are identical.
    """
    digest = hashlib.sha256()
    for source in sorted(sources):
        digest.update(source.name.encode("utf-8"))
        digest.update(b"\0")
        tree = _fingerprint_tree(source)
        if tree == _UNREADABLE_FINGERPRINT:
            return _UNREADABLE_FINGERPRINT
        digest.update(tree.encode("utf-8"))
        digest.update(b"\0")
    return digest.hexdigest()


def is_daemon_worker() -> bool:
    """True when this process is the worker that owns single-point preparation.

    Single-worker deployments set no such variable, and the lone process is the
    owner by default — that keeps the rule from inverting behaviour that
    predates multi-worker support.
    """
    return (os.environ.get(_DAEMON_WORKER_ENV) or "").strip() == "1"


def is_multi_worker() -> bool:
    """True when several Python workers share this container.

    Derived from the variables the entrypoint sets, never from a worker count
    the Python side would have to be told separately: a second source of truth
    for "am I alone" is how a coordinating worker ends up waiting on nobody.
    """
    if is_daemon_worker():
        return True
    return bool((os.environ.get("BLADE_AGENT_DAEMON_WORKER_URL") or "").strip())


def _marker_path(workspace_root: Path, key: str) -> Path:
    """Internal startup state, kept out of the user-visible workspace root.

    The workspace root holds session directories and is browsable by the user;
    ``.blade/`` is where this repository already keeps internal state.
    """
    return workspace_root / ".blade" / f"ready-{key}.json"


def _fingerprint_tree(root: Path) -> str:
    """Stable digest of a prepared tree, so a repeat run can reuse it.

    Mirrors ``host._engine_helpers.directory_content_fingerprint`` deliberately:
    the marker must describe the same content the host-side check compares, or
    a worker would rebuild a tree the owner just published.
    """
    digest = hashlib.sha256()
    if root.is_dir():
        for path in sorted(root.rglob("*")):
            if path.is_dir() or "__pycache__" in path.parts:
                continue
            try:
                body = path.read_bytes()
            except OSError:
                # A concurrent republish is mid-swap. Return a sentinel rather
                # than an empty string: "" also encodes "no fingerprint
                # requested", and two readers sharing that value would take a
                # half-read tree for a match and return early.
                return _UNREADABLE_FINGERPRINT
            digest.update(path.relative_to(root).as_posix().encode("utf-8"))
            digest.update(b"\0")
            digest.update(body)
            digest.update(b"\0")
    return digest.hexdigest()


def _publish_marker(marker: Path, payload: dict[str, object]) -> None:
    """Atomically publish ``payload``; readers never see a partial file."""
    marker.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(
        prefix=f".{marker.name}.", suffix=".tmp", dir=marker.parent
    )
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, marker)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def _read_marker(marker: Path) -> dict[str, object] | None:
    try:
        raw = marker.read_bytes()
    except OSError:
        return None
    try:
        payload = json.loads(raw)
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def _fingerprint(fingerprint_of: Callable[[], str] | None) -> str:
    return fingerprint_of() if fingerprint_of is not None else ""


def _marker_satisfies(
    payload: dict[str, object],
    fingerprint_of: Callable[[], str] | None,
) -> bool:
    """Whether a published marker already covers what this worker needs.

    Without ``fingerprint_of`` the marker only proves the owner ran, which is
    all a caller that does not track content asked for.
    """
    if fingerprint_of is None:
        return True
    published = payload.get("fingerprint")
    if published == _UNREADABLE_FINGERPRINT:
        return False
    return published == fingerprint_of()


def _result_from_marker(payload: dict[str, object]) -> Path | None:
    path = payload.get("path")
    return Path(str(path)) if path else None


def prepare_once(
    *,
    workspace_root: Path,
    key: str,
    prepare: Callable[[], Path | None],
    fingerprint_of: Callable[[], str] | None = None,
    wait_seconds: float = DEFAULT_WAIT_SECONDS,
) -> Path | None:
    """Run ``prepare`` on one worker; every worker gets its result.

    ``prepare`` materializes the shared path and returns it (``None`` when the
    deployment has nothing to prepare). Every caller receives that value: the
    owner from running ``prepare``, everyone else from the marker. Returning it
    rather than relying on a side effect is load-bearing — a non-owner that
    skips ``prepare`` would otherwise never initialize the field it is expected
    to carry, and the first use would raise ``AttributeError`` far from here.

    ``fingerprint_of`` is an optional callable returning the current content
    digest of the prepared path. It lets a restarted worker reuse what an
    earlier generation published instead of rebuilding, and makes a changed
    source republish.

    Outside multi-worker deployments ``prepare`` runs directly, so behaviour is
    what it was before this module existed.
    """
    marker = _marker_path(workspace_root, key)

    if not is_multi_worker() or is_daemon_worker():
        result = prepare()
        _publish_marker(
            marker,
            {
                "key": key,
                "pid": os.getpid(),
                "path": "" if result is None else str(result),
                "fingerprint": _fingerprint(fingerprint_of),
                "published_at": time.time(),
            },
        )
        return result

    # A peer already prepared this in an earlier generation and the content
    # still matches, so there is nothing to wait for.
    existing = _read_marker(marker)
    if existing is not None and _marker_satisfies(existing, fingerprint_of):
        return _result_from_marker(existing)

    deadline = time.monotonic() + wait_seconds
    while time.monotonic() < deadline:
        payload = _read_marker(marker)
        if payload is not None and _marker_satisfies(payload, fingerprint_of):
            return _result_from_marker(payload)
        time.sleep(_POLL_SECONDS)

    # The owner is unreachable or slow. Preparing here risks the same collision
    # this module exists to prevent, but a worker that cannot serve is worse
    # than one that races a peer, so the timeout falls back to doing the work.
    logger.warning(
        "single-point preparation %r was not published within %.0fs; "
        "preparing it in this worker instead",
        key,
        wait_seconds,
    )
    return prepare()
