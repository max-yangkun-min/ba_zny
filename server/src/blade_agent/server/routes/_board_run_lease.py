"""Whether a board run's executor is still working on it.

Settlement used to answer this by waiting for the run's end to show up, first in
the session history and later in ``session_run_terminals``. Both are records the
executor leaves *after* it finishes, so they can say "it ended" but never "it is
still ending" — and a settlement that cannot tell those apart has to choose
between waiting forever and settling while the runner is still writing.

The runner already publishes the answer: it holds a lease in Redis for the whole
time it owns a session, renews it every ``leaseTTL``, and releases it on exit.
Reading that lease is how this module decides.

Two keys matter:

``sess:{session}:lease``   value ``"<runner id>|<user id>"``, TTL 30s.
                           Present means *some* runner owns the session.
``runner:{runner id}``     heartbeat key, TTL 30s. Present means that runner
                           process is alive; its absence means the lease belongs
                           to a dead process that has not expired yet.

The lease is per session, not per run, so "a lease exists" cannot mean "this run
is running". It means "this session is busy", and the caller still has to ask
whether the run it cares about has a recorded end. The two checks are ordered so
that each covers the other's blind spot:

- lease absent                → the executor exited or died; settle
- lease present               → still running, wait

The lease alone decides, because it is the only signal whose lifetime covers the
whole execution. A recorded end is written *before* the executor is done: the
runner appends ``run_end`` and only then runs automatic compaction and releases
the lease in ``Close()`` (``ba/internal/runner/loop/run_exit.go``), while the
consumer can persist the terminal row immediately. Treating the recorded row as
"finished" would settle under a runner that is still compacting and writing the
session — the workspace teardown would then delete the work it is writing into.

Known window, accepted rather than closed here. The main run path deliberately
keeps executing when renewal fails (``ba/internal/runner/loop/run_admitted.go``),
and the acquire script rebuilds an expired lease on the next renewal, so after
Redis is unavailable for longer than the TTL there is a gap of up to one renewal
interval (10s) in which a live executor looks unleased. The replay path does not
have this gap: it cancels the run when renewal fails
(``ba/internal/runner/loop/replay.go``). Closing the window means making the main
path behave like the replay path, which is a runner change, and the same gap
already applies to every other place that reads the lease (``StartClaim``,
``PruneDeadLease``). Tracked in #4479.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

logger = logging.getLogger(__name__)

def _lease_keys(session_id: str) -> tuple[str, str]:
    """The lease key and the runner heartbeat key prefix for a session.

    The braces are Redis Cluster hash tags in the runner's own key format, kept
    verbatim so this reads the same key the runner writes.
    """
    return f"sess:{{{session_id}}}:lease", "runner:{"


def recorded_terminal(database: Any, session_id: str, run_id: str) -> str | None:
    """The recorded end status for a run, or None while it has not ended.

    A deployment older than the table, or a database without it, reports None:
    absence of the row must never be read as "it ended".
    """
    if not session_id or not run_id:
        return None
    import sqlalchemy as sa

    try:
        with database.connect() as conn:
            row = conn.execute(sa.text(
                "SELECT status FROM session_run_terminals "
                "WHERE session_id=:sid AND run_id=:rid"
            ), {"sid": session_id, "rid": run_id}).first()
    except Exception:
        logger.debug(
            "run terminal lookup unavailable: session=%s run=%s", session_id, run_id,
            exc_info=True,
        )
        return None
    if row is None:
        return None
    status = str(row.status or "").strip()
    return status or None


# The connection pool only bounds how long acquiring a connection may take; a
# command against a black-holed Redis can hang indefinitely. The dispatcher
# checks pending settlements one after another, so a single hung read would stop
# every run behind it from settling — a timeout turns it into the conservative
# "unknown, keep waiting" answer instead.
_REDIS_READ_TIMEOUT = 2.0


def session_lease_holder(redis: Any) -> Any:
    """Return a function reading the live runner id for a session, or None.

    Redis is optional: a deployment without the runner queue has no leases and
    settles from recorded terminals alone.
    """
    if redis is None:
        return None

    async def holder(session_id: str) -> str | None:
        lease_key, _ = _lease_keys(session_id)
        try:
            raw = await asyncio.wait_for(redis.get(lease_key), _REDIS_READ_TIMEOUT)
        except Exception:
            # A configured Redis that cannot be read is not evidence that the
            # executor stopped. Report it as unknown so the caller keeps waiting
            # instead of settling under a runner that may still be writing.
            logger.warning(
                "runner lease lookup failed: session=%s", session_id, exc_info=True,
            )
            raise
        if not raw:
            return None
        runner_id = str(raw).split("|", 1)[0].strip()
        if not runner_id:
            return None
        try:
            alive = await asyncio.wait_for(
                redis.exists(f"runner:{{{runner_id}}}"), _REDIS_READ_TIMEOUT,
            )
        except Exception:
            logger.warning(
                "runner heartbeat lookup failed: runner=%s", runner_id, exc_info=True,
            )
            raise
        if alive:
            return runner_id
        # The owner's heartbeat is gone, but the lease key may not be: another
        # process can prune a dead lease and acquire the session between the two
        # reads. Only a lease that is still ours (or already gone) proves nobody
        # owns the session, so re-read it before answering.
        try:
            current = await asyncio.wait_for(redis.get(lease_key), _REDIS_READ_TIMEOUT)
        except Exception:
            logger.warning(
                "runner lease re-read failed: session=%s", session_id, exc_info=True,
            )
            raise
        if current and str(current).split("|", 1)[0].strip() != runner_id:
            # Someone else holds it now; that owner may well be alive.
            return str(current).split("|", 1)[0].strip()
        # A lease whose owner has stopped renewing is a dead process waiting out
        # its TTL. Reporting it as absent lets settlement proceed now instead of
        # waiting up to leaseTTL for the key to expire on its own.
        return None

    return holder


async def executor_still_running(
    *, redis: Any, database: Any, session_id: str, run_id: str,
) -> bool:
    """Whether this run's executor may still be writing to its session.

    The lease is the only signal that spans the whole execution, so it decides on
    its own. A recorded terminal does *not* mean the executor is done: the runner
    writes ``run_end`` first and only then runs automatic compaction and releases
    the lease, so a run with a recorded end can still be writing its session.

    - no lease            → the executor exited or died
    - lease present       → still running, whatever the terminal table says
    - no Redis configured → this deployment has no runner queue; the recorded
                            end decides
    - Redis read fails    → unknown, so keep waiting
    """
    if not session_id or not run_id:
        return False
    holder = session_lease_holder(redis)
    if holder is None:
        # No runner queue in this deployment: there are no leases, so the
        # recorded end is the only signal there is. This is the path every
        # deployment without a runner takes, and the executor there reports its
        # own result — keep it deciding, as it always has.
        return False
    try:
        return await holder(session_id) is not None
    except Exception:
        logger.warning(
            "treating a run as possibly running: lease store unavailable: "
            "session=%s run=%s", session_id, run_id, exc_info=True,
        )
        return True
