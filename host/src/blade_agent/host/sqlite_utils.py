"""Small SQLite helpers shared by host and server stores."""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
import sqlite3
from typing import Any

# Connection-level pragmas applied to every SQLite connection by default.
# Safe for both WAL and rollback-journal databases; they mainly cut the
# per-transaction fsync cost under load:
#   - synchronous=NORMAL: under WAL, fsync only at checkpoint instead of on
#     every commit (removes the dominant fdatasync cost observed under load)
#   - temp_store=MEMORY: keep temp tables/indexes in memory
#   - cache_size=-16000: 16 MB page cache per connection (negative value = KiB)
#
# busy_timeout is applied separately, derived from the connect() ``timeout`` so
# the lock-wait budget stays consistent with what the caller asked for.
_DEFAULT_PRAGMAS: tuple[str, ...] = (
    "PRAGMA synchronous=NORMAL",
    "PRAGMA temp_store=MEMORY",
    "PRAGMA cache_size=-16000",
)


def connect_sqlite(
    db_path: str | Path,
    *,
    timeout: float = 10,
    check_same_thread: bool = False,
    row_factory: Any | None = None,
    pragmas: Iterable[str] = (),
    apply_default_pragmas: bool = True,
) -> sqlite3.Connection:
    """Open a SQLite connection and close it if initialization fails.

    Default performance pragmas (see ``_DEFAULT_PRAGMAS``) are applied before
    the caller-supplied ``pragmas`` so callers can still override them. Pass
    ``apply_default_pragmas=False`` to opt out entirely.
    """

    conn = sqlite3.connect(
        str(db_path),
        timeout=timeout,
        check_same_thread=check_same_thread,
    )
    try:
        if row_factory is not None:
            conn.row_factory = row_factory
        if apply_default_pragmas:
            # Mirror the connect() timeout so callers relying on ``timeout``
            # keep the same lock-wait budget (sqlite3.connect already sets the
            # busy timeout from ``timeout``; keep them in sync here).
            conn.execute(f"PRAGMA busy_timeout={int(timeout * 1000)}")
            for pragma in _DEFAULT_PRAGMAS:
                conn.execute(pragma)
        for pragma in pragmas:
            conn.execute(pragma)
    except Exception:
        conn.close()
        raise
    return conn
